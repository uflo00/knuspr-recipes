import pytest
from cookidoo_api import Cookidoo
from pydantic import ValidationError

from guided import format_time, from_raw, render, to_instruction
from schemas import CustomRecipe, Step

INGREDIENTS = ["1 oignon", "500 g de farine"]


def step(text, *settings, ingredients=()):
    return Step(text=text, settings=list(settings), ingredients=list(ingredients))


def wire(instruction):
    """The step as cookidoo-api sends it to Cookidoo."""
    return Cookidoo._process_recipe_steps([instruction], INGREDIENTS)[0]


def test_format_time():
    assert format_time(5) == "5 sec"
    assert format_time(90) == "1 min 30 sec"
    assert format_time(5400) == "1 h 30 min"
    assert format_time(0.5) == "0.5 sec"
    assert format_time(5, "de-DE") == "5 Sek."
    assert format_time(90, "de-DE") == "1 Min. 30 Sek."
    assert format_time(5400, "de-DE") == "1 Std. 30 Min."


@pytest.mark.parametrize(
    ("settings", "german", "french", "english"),
    [
        (
            {"time": 1200, "temperature": "100", "speed": "soft", "reverse": True},
            "20 Min./100°C/Linkslauf/Sanftrührstufe",
            "20 min/100°C/sens inverse/vitesse mijotage",
            "20 min/100°C/reverse/stirring speed",
        ),
        (
            {"time": 1200, "temperature": "varoma", "speed": "1"},
            "20 Min./Varoma/Stufe 1",
            "20 min/Varoma/vitesse 1",
            None,
        ),
        ({"mode": "dough", "time": 120}, "Teigmodus/2 Min.", "Pétrin/2 min", "Dough mode/2 min"),
        (
            {"mode": "browning", "time": 300, "temperature": "160", "power": "intense"},
            "Anbraten/5 Min./160°C/intensiv",
            "Rissolage/5 min/160°C/intense",
            "Browning/5 min/160°C/intense",
        ),
        (
            {"mode": "steaming", "time": 1200, "speed": "1", "accessory": "simmering_basket"},
            "Dampfgaren/20 Min./Gareinsatz/Stufe 1",
            "Cuisson vapeur/20 min/panier cuisson/vitesse 1",
            "Steaming/20 min/simmering basket/speed 1",
        ),
        (
            {"mode": "turbo", "time": 0.5, "pulses": 3},
            "Turbo/0.5 Sek./3 Mal",
            "Turbo/0.5 sec/3 fois",
            "Turbo/0.5 sec/3 times",
        ),
        ({"mode": "rice_cooker"}, "Reiskocher", "Rice cooker", "Rice cooker"),
        (
            {"mode": "warm_up", "temperature": "65", "speed": "soft"},
            "Aufwärmen/65°C/Sanftrührstufe",
            "Réchauffage/65°C/vitesse mijotage",
            "Warm up/65°C/stirring speed",
        ),
        (
            {"mode": "blend", "time": 60, "speed": "10"},
            "Pürieren/1 Min./Stufe 10",
            "Mixage/1 min/vitesse 10",
            "Blend/1 min/speed 10",
        ),
    ],
)
def test_render(settings, german, french, english):
    parsed = step("{settings}", settings).settings[0]
    assert render(parsed, "de-DE") == german
    assert render(parsed, "fr-FR") == french
    if english:
        assert render(parsed, "en-GB") == english


@pytest.mark.parametrize(
    ("settings", "annotation"),
    [
        (
            {"time": 180, "temperature": "120", "speed": "1"},
            {
                "type": "TTS",
                "data": {"time": 180, "temperature": {"value": "120", "unit": "C"}, "speed": "1"},
            },
        ),
        (
            {"time": 1200, "temperature": "varoma", "speed": "soft", "reverse": True},
            {
                "type": "TTS",
                "data": {
                    "time": 1200,
                    "temperature": {"value": "varoma"},
                    "speed": "soft",
                    "direction": "CCW",
                },
            },
        ),
        ({"mode": "dough", "time": 120}, {"type": "MODE", "name": "dough", "data": {"time": 120}}),
        (
            {"mode": "browning", "time": 300, "temperature": "140", "power": "gentle"},
            {
                "type": "MODE",
                "name": "browning",
                "data": {
                    "time": 300,
                    "temperature": {"value": "140", "unit": "C"},
                    "power": "Gentle",
                },
            },
        ),
        (
            {
                "mode": "steaming",
                "time": 1200,
                "speed": "1",
                "reverse": True,
                "accessory": "varoma_and_simmering_basket",
            },
            {
                "type": "MODE",
                "name": "steaming",
                "data": {
                    "time": 1200,
                    "speed": "1",
                    "direction": "CCW",
                    "accessory": "VaromaAndSimmeringBasket",
                },
            },
        ),
        (
            {"mode": "turbo", "time": 0.5, "pulses": 3},
            {"type": "MODE", "name": "turbo", "data": {"time": 0.5, "pulseCount": 3}},
        ),
        ({"mode": "rice_cooker"}, {"type": "MODE", "name": "rice_cooker", "data": {}}),
        (
            {"mode": "warm_up", "temperature": "65", "speed": "2"},
            {
                "type": "MODE",
                "name": "warm_up",
                "data": {"temperature": {"value": "65", "unit": "C"}, "speed": "2"},
            },
        ),
        (
            {"mode": "blend", "time": 60, "speed": "10"},
            {"type": "MODE", "name": "blend", "data": {"time": 60, "speed": "10"}},
        ),
    ],
)
def test_wire_format_and_round_trip(settings, annotation):
    original = step("Dann {settings}.", settings)
    sent = wire(to_instruction(original, "de-DE"))
    slot = render(original.settings[0], "de-DE")
    assert sent["text"] == f"Dann {slot}."
    assert sent["annotations"] == [{**annotation, "position": {"offset": 5, "length": len(slot)}}]
    assert from_raw(sent) == original


def test_plain_steps():
    assert to_instruction("Warm servieren.", "de-DE") == "Warm servieren."
    assert from_raw("Warm servieren.") == "Warm servieren."
    assert from_raw({"type": "STEP", "text": "Warm servieren."}) == "Warm servieren."


def test_several_settings_and_ingredient_links():
    original = step(
        "Mettre l'oignon, mixer {settings}, puis faire revenir {settings}.",
        {"time": 5, "speed": "5"},
        {"time": 180, "temperature": "120", "speed": "1"},
        ingredients=[{"text": "l'oignon", "ingredient": "1 oignon"}],
    )
    instruction = to_instruction(original, "fr-FR")
    assert instruction.text == (
        "Mettre l'oignon, mixer 5 sec/vitesse 5, puis faire revenir 3 min/120°C/vitesse 1."
    )
    sent = wire(instruction)
    assert sent["annotations"][2] == {
        "type": "INGREDIENT",
        "data": {"description": "1 oignon"},
        "position": {"offset": 7, "length": 8},
    }
    assert from_raw(sent) == original


def test_positions_count_utf16_units():
    stored = {
        "type": "STEP",
        "text": "🔥 Zerkleinern 5 Sek./Stufe 5.",
        "annotations": [
            {
                "type": "TTS",
                "position": {"offset": 15, "length": 14},
                "data": {"time": 5, "speed": "5"},
            }
        ],
    }
    assert from_raw(stored) == step("🔥 Zerkleinern {settings}.", {"time": 5, "speed": "5"})


def test_same_settings_twice_in_a_step_is_rejected():
    twice = step(
        "Mixer {settings}, puis {settings}.", {"time": 5, "speed": "5"}, {"time": 5, "speed": "5"}
    )
    with pytest.raises(ValueError, match="split the step"):
        to_instruction(twice, "fr-FR")


@pytest.mark.parametrize(
    "settings",
    [
        {"time": 10, "speed": "12"},
        {"time": 10, "speed": "4", "temperature": "130"},
        {"time": 0, "speed": "4"},
        {"time": 360000, "speed": "4"},
        {"time": 10, "speed": "4", "power": "high"},
        {"mode": "browning", "time": 300, "temperature": "120", "power": "gentle"},
        {"mode": "browning", "time": 2700, "temperature": "150", "power": "gentle"},
        {"mode": "steaming", "time": 600, "speed": "6"},
        {"mode": "turbo", "time": 3},
        {"mode": "turbo", "time": 1, "pulses": 11},
        {"mode": "warm_up", "temperature": "65", "speed": "1", "time": 600},
        {"mode": "sous_vide", "time": 3600},
    ],
)
def test_invalid_settings_are_rejected(settings):
    with pytest.raises(ValidationError):
        step("{settings}", settings)


def test_step_checks():
    with pytest.raises(ValidationError, match="placeholder"):
        step("Mixer.", {"time": 10, "speed": "4"})
    with pytest.raises(ValidationError, match="settings or ingredients"):
        step("Mixer.")
    with pytest.raises(ValidationError, match="not in the step text"):
        step("Mixer.", ingredients=[{"text": "farine", "ingredient": "500 g de farine"}])
    with pytest.raises(ValidationError, match="step object"):
        CustomRecipe(name="x", ingredients=["a"], steps=["Mixer {settings}."])
    with pytest.raises(ValidationError, match="ingredient list"):
        CustomRecipe(
            name="x",
            ingredients=["a"],
            steps=[step("Salz zugeben.", ingredients=[{"text": "Salz", "ingredient": "Salz"}])],
        )
