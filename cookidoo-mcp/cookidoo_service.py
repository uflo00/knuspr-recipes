"""
Cookidoo Service

Encapsulates all cookidoo-api 0.19 logic for interacting with the Cookidoo platform.
Based on alexandrepa/mcp-cookidoo (MIT License), extended with:
- Token-based authentication for stateless OAuth 2.1 HTTP requests
- Shopping list, My Week calendar scheduling, and custom recipe deletion
- German (de / de-DE / TM7) defaults
"""

from __future__ import annotations

import asyncio
import datetime
import os
from collections.abc import Callable
from dataclasses import dataclass

from aiohttp import ClientSession, CookieJar
from cookidoo_api import (
    Cookidoo,
    CookidooAuthData,
    CookidooConfig,
    CookidooCreateCustomRecipe,
    CookidooCustomRecipe,
    CookidooLocalizationConfig,
    CookidooSearchResult,
    CookidooShoppingRecipeDetails,
    CookidooUpdateCustomRecipe,
    ThermomixMachineType,
)
from cookidoo_api.const import CUSTOM_RECIPES_PATH_ACCEPT
from cookidoo_api.helpers import (
    cookidoo_custom_recipe_from_json,
    cookidoo_search_result_from_json,
    get_localization_options,
)
from cookidoo_api.types import (
    CookidooAdditionalItem,
    CookidooCalendarDay,
    CookidooIngredientItem,
    CookidooShoppingRecipe,
)
from dotenv import load_dotenv

from guided import to_instruction
from schemas import CustomRecipe


@dataclass(frozen=True)
class CookidooSettings:
    """Settings loaded from the environment / .env file or per-request OAuth token."""

    email: str
    password: str = ""
    country: str = "de"
    language: str = "de-DE"
    device: ThermomixMachineType = ThermomixMachineType.TM7


@dataclass(frozen=True)
class ShoppingListSnapshot:
    """Combined view of Cookidoo shopping list recipes, ingredients, and extra items."""

    recipes: list[CookidooShoppingRecipe]
    ingredients: list[CookidooIngredientItem]
    additional_items: list[CookidooAdditionalItem]


def parse_device(
    raw: str | None, default: ThermomixMachineType = ThermomixMachineType.TM7
) -> ThermomixMachineType:
    """Parse a Thermomix device name (TM5, TM6, TM7)."""
    if not raw or not raw.strip():
        return default
    device = raw.strip().upper()
    try:
        return ThermomixMachineType(device)
    except ValueError:
        valid = ", ".join(m.value for m in ThermomixMachineType)
        raise ValueError(f"Unknown Thermomix device '{device}'. Use one of: {valid}") from None


def load_cookidoo_settings() -> CookidooSettings:
    """Load Cookidoo settings from the environment (and .env file if present)."""
    load_dotenv()

    email = os.getenv("COOKIDOO_EMAIL")
    password = os.getenv("COOKIDOO_PASSWORD")
    if not email or not password:
        raise ValueError(
            "Missing Cookidoo credentials. Please set COOKIDOO_EMAIL and "
            "COOKIDOO_PASSWORD in your environment or .env file"
        )

    return CookidooSettings(
        email=email,
        password=password,
        country=os.getenv("COOKIDOO_COUNTRY", "de").lower(),
        language=os.getenv("COOKIDOO_LANGUAGE", "de-DE"),
        device=parse_device(os.getenv("COOKIDOO_DEVICE", "TM7")),
    )


async def authenticate_cookidoo(
    email: str,
    password: str,
    country: str = "de",
    language: str = "de-DE",
) -> tuple[CookidooAuthData, CookidooLocalizationConfig]:
    """Perform a one-time Cookidoo login and return OAuth tokens + localization.

    The password is only used for this login call and is never persisted.
    """
    localizations = await get_localization_options(country=country.lower(), language=language)
    if not localizations:
        # Fallback: match by country alone if exact BCP-47 language tag wasn't listed
        localizations = await get_localization_options(country=country.lower())
    if not localizations:
        raise ValueError(f"No Cookidoo site for country '{country}' and language '{language}'")

    localization = localizations[0]
    async with ClientSession(cookie_jar=CookieJar(unsafe=True)) as session:
        client = Cookidoo(
            session=session,
            cfg=CookidooConfig(email=email, password=password, localization=localization),
        )
        await client.login()
        auth_data = client.auth_data
        if auth_data is None:
            raise RuntimeError("Cookidoo login succeeded without returning OAuth tokens.")
        return auth_data, localization


async def refresh_cookidoo_tokens(
    auth_data: CookidooAuthData,
    localization: CookidooLocalizationConfig,
) -> CookidooAuthData:
    """Refresh an expired Cookidoo access token using its refresh token."""
    async with ClientSession(cookie_jar=CookieJar(unsafe=True)) as session:
        client = Cookidoo(
            session=session,
            cfg=CookidooConfig(email="", password="", localization=localization),
        )
        client.apply_auth_data(auth_data)
        await client.refresh()
        refreshed = client.auth_data
        if refreshed is None:
            raise RuntimeError("Cookidoo token refresh did not return updated tokens.")
        return refreshed


class CookidooService:
    """Service class for managing Cookidoo API interactions."""

    def __init__(
        self,
        settings: CookidooSettings,
        *,
        auth_data: CookidooAuthData | None = None,
        localization: CookidooLocalizationConfig | None = None,
        on_auth_data_update: Callable[[CookidooAuthData], None] | None = None,
    ):
        self.settings = settings
        self._initial_auth_data = auth_data
        self._initial_localization = localization
        self._on_auth_data_update = on_auth_data_update
        self._api_client: Cookidoo | None = None
        self._session: ClientSession | None = None
        self._lock = asyncio.Lock()

    @classmethod
    def from_auth_data(
        cls,
        *,
        email: str,
        auth_data: CookidooAuthData,
        localization: CookidooLocalizationConfig,
        device: ThermomixMachineType = ThermomixMachineType.TM7,
        on_auth_data_update: Callable[[CookidooAuthData], None] | None = None,
    ) -> CookidooService:
        """Create a passwordless service backed by pre-authenticated Cookidoo OAuth tokens."""
        settings = CookidooSettings(
            email=email,
            password="",
            country=localization.country_code,
            language=localization.language,
            device=device,
        )
        return cls(
            settings,
            auth_data=auth_data,
            localization=localization,
            on_auth_data_update=on_auth_data_update,
        )

    async def login(self) -> Cookidoo:
        """Authenticate with Cookidoo and return the API client."""
        async with self._lock:
            await self._close_session()

            if self._initial_auth_data is not None and self._initial_localization is not None:
                self._session = ClientSession(cookie_jar=CookieJar(unsafe=True))
                try:
                    client = Cookidoo(
                        session=self._session,
                        cfg=CookidooConfig(
                            email=self.settings.email,
                            password="",
                            localization=self._initial_localization,
                        ),
                        on_auth_data_update=self._on_auth_data_update,
                    )
                    client.apply_auth_data(self._initial_auth_data)
                except BaseException:
                    await self._close_session()
                    raise
                self._api_client = client
                return client

            localizations = await get_localization_options(
                country=self.settings.country, language=self.settings.language
            )
            if not localizations:
                raise ValueError(
                    f"No Cookidoo site for country '{self.settings.country}' and "
                    f"language '{self.settings.language}'"
                )

            self._session = ClientSession(cookie_jar=CookieJar(unsafe=True))
            try:
                client = Cookidoo(
                    session=self._session,
                    cfg=CookidooConfig(
                        email=self.settings.email,
                        password=self.settings.password,
                        localization=localizations[0],
                    ),
                    on_auth_data_update=self._on_auth_data_update,
                )
                await client.login()
            except BaseException:
                await self._close_session()
                raise

            self._api_client = client
            return client

    async def client(self) -> Cookidoo:
        """Return the authenticated client, initializing lazily on first use."""
        if self._api_client is None:
            return await self.login()
        return self._api_client

    async def _close_session(self) -> None:
        self._api_client = None
        if self._session is not None:
            await self._session.close()
            self._session = None

    async def close(self) -> None:
        """Close the aiohttp session."""
        async with self._lock:
            await self._close_session()

    async def search_recipes(
        self,
        query: str | None = None,
        ingredients: list[str] | None = None,
        max_total_time: int | None = None,
        max_results: int = 10,
    ) -> CookidooSearchResult:
        """Search the Cookidoo catalogue. `max_total_time` is in minutes."""
        api = await self.client()
        locale = api.localization.language.split("-")[0]
        params: list[tuple[str, str]] = [("languages", locale)]
        if query:
            params.append(("query", query))
        params += [("ingredients", ingredient) for ingredient in ingredients or []]
        if max_total_time:
            params.append(("totalTime", str(max_total_time * 60)))
        params.append(("limit", str(max_results)))

        await api._ensure_endpoints()
        url = api.api_endpoint / api._path("search:home").format(locale=locale)
        result = await api._request_json("get", url, "search recipes", params=params)
        if not result:
            return CookidooSearchResult(recipes=[], total=0)
        return cookidoo_search_result_from_json(result, api.localization)

    async def get_recipe_details(self, recipe_id: str) -> CookidooShoppingRecipeDetails:
        api = await self.client()
        return await api.get_recipe_details(recipe_id)

    async def list_custom_recipes(self) -> list[CookidooCustomRecipe]:
        api = await self.client()
        return await api.list_custom_recipes()

    async def get_custom_recipe(self, recipe_id: str) -> tuple[CookidooCustomRecipe, list]:
        """Fetch a custom recipe along with its raw Cookidoo step JSON."""
        api = await self.client()
        await api._ensure_endpoints()
        url = api.api_endpoint / api._path("customer-recipes:recipe-details").format(
            **api.localization.__dict__, id=recipe_id
        )
        result = await api._request_json(
            "get", url, "loading custom recipe", headers={"ACCEPT": CUSTOM_RECIPES_PATH_ACCEPT}
        )
        recipe = cookidoo_custom_recipe_from_json(result, api.localization)
        steps = result["recipeContent"].get("instructions") or [
            step if isinstance(step, str) else step.text for step in recipe.instructions
        ]
        return recipe, list(steps)

    async def create_custom_recipe(self, recipe: CustomRecipe) -> CookidooCustomRecipe:
        """Create a brand new custom recipe on the user's account."""
        api = await self.client()
        return await api.create_custom_recipe(
            CookidooCreateCustomRecipe(
                name=recipe.name,
                ingredients=recipe.ingredients,
                instructions=[
                    to_instruction(step, self.settings.language) for step in recipe.steps
                ],
                serving_size=recipe.servings,
                active_time=recipe.prep_time * 60,
                total_time=recipe.total_time * 60,
                tools=[self.settings.device],
                hints=recipe.hints or [],
            )
        )

    async def update_custom_recipe(
        self, recipe_id: str, recipe: CustomRecipe
    ) -> CookidooCustomRecipe:
        """Replace the content of an existing custom recipe."""
        api = await self.client()
        return await api.update_custom_recipe(
            recipe_id,
            CookidooUpdateCustomRecipe(
                name=recipe.name,
                ingredients=recipe.ingredients,
                instructions=[
                    to_instruction(step, self.settings.language) for step in recipe.steps
                ],
                serving_size=recipe.servings,
                active_time=recipe.prep_time * 60,
                total_time=recipe.total_time * 60,
                hints=recipe.hints or [],
            ),
        )

    async def delete_custom_recipe(self, recipe_id: str) -> None:
        """Delete one of the user's custom recipes."""
        api = await self.client()
        await api.remove_custom_recipe(recipe_id)

    async def get_shopping_list(self) -> ShoppingListSnapshot:
        """Read the Cookidoo shopping list (recipes, ingredient items, and extra items)."""
        api = await self.client()
        recipes, ingredients, additional_items = await asyncio.gather(
            api.get_shopping_list_recipes(),
            api.get_ingredient_items(),
            api.get_additional_items(),
        )
        return ShoppingListSnapshot(
            recipes=recipes,
            ingredients=ingredients,
            additional_items=additional_items,
        )

    async def add_to_shopping_list(
        self,
        *,
        recipe_ids: list[str] | None = None,
        custom_recipe_ids: list[str] | None = None,
        additional_items: list[str] | None = None,
    ) -> None:
        """Add catalogue/custom recipes or free-text items to the Cookidoo shopping list."""
        api = await self.client()
        if recipe_ids:
            await api.add_ingredient_items_for_recipes(recipe_ids)
        if custom_recipe_ids:
            await api.add_ingredient_items_for_custom_recipes(custom_recipe_ids)
        if additional_items:
            await api.add_additional_items(additional_items)

    async def get_meal_plan(self, day: datetime.date) -> list[CookidooCalendarDay]:
        """Get the Cookidoo My Week calendar for the week containing `day`."""
        api = await self.client()
        return await api.get_recipes_in_calendar_week(day, resolve_custom_recipes=True)

    async def schedule_recipe(
        self,
        day: datetime.date,
        *,
        recipe_ids: list[str] | None = None,
        custom_recipe_ids: list[str] | None = None,
    ) -> CookidooCalendarDay | None:
        """Schedule catalogue and/or custom recipes onto `day` in Cookidoo My Week."""
        api = await self.client()
        last_day: CookidooCalendarDay | None = None
        if recipe_ids:
            last_day = await api.add_recipes_to_calendar(day, recipe_ids)
        if custom_recipe_ids:
            last_day = await api.add_custom_recipes_to_calendar(day, custom_recipe_ids)
        return last_day

    async def remove_from_meal_plan(
        self,
        day: datetime.date,
        recipe_id: str,
        *,
        is_custom: bool = False,
    ) -> CookidooCalendarDay:
        """Remove a planned catalogue or custom recipe from `day`."""
        api = await self.client()
        if is_custom:
            return await api.remove_custom_recipe_from_calendar(day, recipe_id)
        return await api.remove_recipe_from_calendar(day, recipe_id)

    @property
    def localization_url(self) -> str | None:
        """Base URL of the Cookidoo site, once connected."""
        if self._api_client is not None:
            return self._api_client.localization.url
        if self._initial_localization is not None:
            return self._initial_localization.url
        return None
