import datetime
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from cookidoo_api import Cookidoo
from fastmcp import Client
from fastmcp.exceptions import ToolError

import server
from cookidoo_service import (
    CookidooService,
    CookidooSettings,
    ShoppingListSnapshot,
    load_cookidoo_settings,
)
from guided import to_instruction
from schemas import CustomRecipe, Step

RECIPE = {
    "name": "Cookies",
    "ingredients": ["200 g Mehl", "100 g Butter"],
    "steps": ["20 Sek./Stufe 4 verrühren", "12 Min. bei 180°C backen"],
    "servings": 6,
    "prep_time": 15,
    "total_time": 30,
    "hints": None,
}


@pytest.fixture
def service(monkeypatch):
    svc = CookidooService(CookidooSettings(email="a@b.c", password="x"))
    for name in (
        "login",
        "search_recipes",
        "get_recipe_details",
        "list_custom_recipes",
        "get_custom_recipe",
        "create_custom_recipe",
        "update_custom_recipe",
        "delete_custom_recipe",
        "get_shopping_list",
        "add_to_shopping_list",
        "get_meal_plan",
        "schedule_recipe",
        "remove_from_meal_plan",
    ):
        monkeypatch.setattr(svc, name, AsyncMock())
    monkeypatch.setattr(server, "_cookidoo_service", svc)
    return svc


async def call(tool, **args):
    async with Client(server.mcp) as client:
        result = await client.call_tool(tool, args)
        return result.content[0].text


async def test_all_tools_registered():
    async with Client(server.mcp) as client:
        names = {t.name for t in await client.list_tools()}
        prompts = {p.name for p in await client.list_prompts()}
    assert names == {
        "search_recipes",
        "get_recipe_details",
        "list_custom_recipes",
        "get_custom_recipe",
        "generate_recipe_structure",
        "upload_custom_recipe",
        "update_custom_recipe",
        "delete_custom_recipe",
        "get_shopping_list",
        "add_to_shopping_list",
        "get_meal_plan",
        "schedule_recipe",
        "remove_from_meal_plan",
    }
    assert prompts == {"create_thermomix_recipe"}


async def test_generate_and_upload_custom_recipe(service):
    service.create_custom_recipe.return_value = SimpleNamespace(
        name="Cookies", id="01ABC", url="https://cookidoo.de/created-recipes/de-DE/01ABC"
    )
    generated = await call(
        "generate_recipe_structure",
        name="Cookies",
        ingredients="200 g Mehl\n100 g Butter",
        steps="1. 20 Sek./Stufe 4 verrühren\n2) 12 Min. bei 180°C backen",
        servings=6,
        prep_time=15,
        total_time=30,
    )
    assert json.loads(generated) == RECIPE

    text = await call("upload_custom_recipe", recipe_json=generated)
    assert "01ABC" in text
    service.create_custom_recipe.assert_awaited_once_with(CustomRecipe(**RECIPE))


async def test_delete_custom_recipe(service):
    text = await call("delete_custom_recipe", recipe_id="01ABC")
    assert "01ABC" in text
    service.delete_custom_recipe.assert_awaited_once_with("01ABC")


async def test_get_shopping_list_filters_owned(service):
    service.get_shopping_list.return_value = ShoppingListSnapshot(
        recipes=[SimpleNamespace(id="r1", name="Risotto")],
        ingredients=[
            SimpleNamespace(
                id="i1", name="Risottoreis", description="300 g", preparation=None, is_owned=False
            ),
            SimpleNamespace(
                id="i2", name="Salz", description="1 TL", preparation=None, is_owned=True
            ),
        ],
        additional_items=[
            SimpleNamespace(id="a1", name="Bio Eier", is_owned=False),
            SimpleNamespace(id="a2", name="Olivenöl", is_owned=True),
        ],
    )
    text = await call("get_shopping_list")
    assert "Risotto (ID: r1)" in text
    assert "300 g Risottoreis" in text
    assert "Bio Eier" in text
    assert "Salz" not in text
    assert "Olivenöl" not in text

    full = await call("get_shopping_list", include_owned=True)
    assert "[x] 1 TL Salz" in full
    assert "[x] Olivenöl" in full


async def test_add_to_shopping_list(service):
    text = await call(
        "add_to_shopping_list",
        recipe_ids=["r1"],
        custom_recipe_ids=["01ABC"],
        additional_items=["Hafermilch"],
    )
    assert "1 catalogue recipe" in text
    assert "1 custom recipe" in text
    assert "1 additional item" in text
    service.add_to_shopping_list.assert_awaited_once_with(
        recipe_ids=["r1"],
        custom_recipe_ids=["01ABC"],
        additional_items=["Hafermilch"],
    )


async def test_meal_plan_read_schedule_and_remove(service):
    service.get_meal_plan.return_value = [
        SimpleNamespace(
            id="2026-12-13",
            title="Sonntag",
            recipes=[
                SimpleNamespace(id="01ABC", name="Thai Curry", total_time=1800, is_custom=True),
            ],
        )
    ]
    text = await call("get_meal_plan", date="2026-12-13")
    assert "Thai Curry [custom, 30 min] (ID: 01ABC)" in text
    service.get_meal_plan.assert_awaited_once_with(datetime.date(2026, 12, 13))

    sched = await call("schedule_recipe", date="2026-12-13", custom_recipe_ids=["01ABC"])
    assert "2026-12-13" in sched
    service.schedule_recipe.assert_awaited_once_with(
        datetime.date(2026, 12, 13), recipe_ids=None, custom_recipe_ids=["01ABC"]
    )

    rem = await call("remove_from_meal_plan", date="2026-12-13", recipe_id="01ABC", is_custom=True)
    assert "01ABC" in rem
    service.remove_from_meal_plan.assert_awaited_once_with(
        datetime.date(2026, 12, 13), "01ABC", is_custom=True
    )


async def test_invalid_date_rejected(service):
    with pytest.raises(ToolError, match="Invalid date"):
        await call("get_meal_plan", date="not-a-date")


async def test_custom_recipe_round_trip_german_steps(service):
    saute = {
        "text": "Die Zwiebel {settings} dünsten.",
        "settings": [
            {"mode": "manual", "time": 180, "temperature": "120", "speed": "1", "reverse": False}
        ],
        "ingredients": [{"text": "Die Zwiebel", "ingredient": "1 Zwiebel"}],
    }
    steps = ["Schälen.", Step(**saute)]
    instructions = [to_instruction(s, "de-DE") for s in steps]
    raw = Cookidoo._process_recipe_steps(instructions, ["1 Zwiebel"])
    recipe = SimpleNamespace(
        name="Suppe",
        ingredients=["1 Zwiebel"],
        serving_size=4,
        active_time=600,
        total_time=1200,
        hints=[],
        url="https://cookidoo.de/created-recipes/de-DE/01ABC",
    )
    service.get_custom_recipe.return_value = (recipe, raw)
    read = (await call("get_custom_recipe", recipe_id="01ABC")).split("\n\n", 1)[1]
    assert json.loads(read)["steps"] == ["Schälen.", saute]


async def test_prompt_defaults_to_german():
    async with Client(server.mcp) as client:
        result = await client.get_prompt("create_thermomix_recipe", {"dish": "Kürbissuppe"})
    text = result.messages[0].content.text
    assert '"Kürbissuppe"' in text
    assert "Thermomix TM7" in text


def test_settings_default_to_de_tm7(monkeypatch):
    monkeypatch.setattr("cookidoo_service.load_dotenv", lambda: None)
    monkeypatch.setenv("COOKIDOO_EMAIL", "a@b.c")
    monkeypatch.setenv("COOKIDOO_PASSWORD", "x")
    monkeypatch.delenv("COOKIDOO_COUNTRY", raising=False)
    monkeypatch.delenv("COOKIDOO_LANGUAGE", raising=False)
    monkeypatch.delenv("COOKIDOO_DEVICE", raising=False)
    settings = load_cookidoo_settings()
    assert settings.country == "de"
    assert settings.language == "de-DE"
    assert settings.device.value == "TM7"
