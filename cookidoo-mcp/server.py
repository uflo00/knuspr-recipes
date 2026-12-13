"""
Cookidoo MCP Server

MCP tool definitions for interacting with Thermomix TM7 & Cookidoo.
Based on alexandrepa/mcp-cookidoo (MIT License), extended with shopping list,
My Week meal-plan scheduling, custom recipe deletion, German prompts, and
per-request OAuth service injection for stateless Cloud Run deployments.
"""

from __future__ import annotations

import datetime
import json
import re
import tomllib
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from contextvars import ContextVar
from pathlib import Path

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from pydantic import ValidationError

from cookidoo_service import CookidooService, load_cookidoo_settings
from guided import from_raw
from schemas import CustomRecipe, Step

PROMPTS_DIR = Path(__file__).parent
VERSION = tomllib.loads((PROMPTS_DIR / "pyproject.toml").read_text())["project"]["version"]
READ_ONLY = {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": True}
WRITE = {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": True}
DESTRUCTIVE = {
    "readOnlyHint": False,
    "destructiveHint": True,
    "idempotentHint": True,
    "openWorldHint": True,
}

# Per-request service bound by the OAuth HTTP gateway (None in local STDIO mode)
_request_service: ContextVar[CookidooService | None] = ContextVar(
    "cookidoo_request_service", default=None
)

# Module-level authenticated session for local STDIO mode, created lazily on first use
_cookidoo_service: CookidooService | None = None


@asynccontextmanager
async def lifespan(server: FastMCP) -> AsyncIterator[None]:
    try:
        yield
    finally:
        if _cookidoo_service is not None:
            await _cookidoo_service.close()


mcp = FastMCP(
    "cookidoo-mcp-server",
    version=VERSION,
    instructions=(
        "Tools for the Thermomix TM7 / Cookidoo platform: search recipes, read ingredients and "
        "steps, read your Cookidoo shopping list and My Week meal plan, create/edit/delete custom "
        "Guided Cooking recipes (synced straight to your TM7), and schedule recipes onto My Week "
        "so they appear ready to cook on the Thermomix. Always show a custom recipe to the user "
        "and get explicit approval before creating, updating, or deleting it."
    ),
    lifespan=lifespan,
)


def _get_service() -> CookidooService:
    scoped = _request_service.get()
    if scoped is not None:
        return scoped
    global _cookidoo_service
    if _cookidoo_service is None:
        try:
            _cookidoo_service = CookidooService(load_cookidoo_settings())
        except ValueError as e:
            raise ToolError(f"Configuration error: {e}") from e
    return _cookidoo_service


def _steps(value: list[str | Step] | str) -> list[str | Step]:
    """Accept a list of plain or structured steps, or a string with one step per line."""
    if isinstance(value, str):
        return _lines(value, strip_numbering=True)
    steps: list[str | Step] = []
    for step in value:
        steps += [step] if isinstance(step, Step) else _lines([step], strip_numbering=True)
    return steps


def _lines(value: list[str] | str, strip_numbering: bool = False) -> list[str]:
    """Accept a list, or a string with one item per line (commas are kept)."""
    items = value.split("\n") if isinstance(value, str) else value
    if strip_numbering:
        items = [re.sub(r"^\s*(\d+[.)-]|[-•*])\s*", "", item) for item in items]
    return [item.strip() for item in items if item.strip()]


def _split_list(text: str) -> list[str]:
    """Split on newlines if present, otherwise on commas."""
    parts = text.split("\n") if "\n" in text else text.split(",")
    return [part.strip() for part in parts if part.strip()]


def _parse_recipe_json(recipe_json: str) -> CustomRecipe:
    try:
        return CustomRecipe.model_validate_json(recipe_json)
    except ValidationError as e:
        raise ToolError(f"Invalid recipe data: {e}") from e


def _parse_date(date_str: str | None) -> datetime.date:
    if not date_str or not date_str.strip() or date_str.strip().lower() == "today":
        return datetime.date.today()
    try:
        return datetime.date.fromisoformat(date_str.strip())
    except ValueError as e:
        raise ToolError(f"Invalid date '{date_str}'. Use YYYY-MM-DD (e.g. 2026-12-13).") from e


def _minutes(seconds: int | None) -> str:
    return f"{round(seconds / 60)} min" if seconds else "?"


def _strip_markup(text: str) -> str:
    return re.sub(r"<[^>]+>", "", text).strip()


@mcp.tool(annotations=READ_ONLY)
async def search_recipes(
    query: str = "",
    ingredients: str = "",
    max_total_time: int | None = None,
    max_results: int = 10,
) -> str:
    """
    Search the Cookidoo recipe catalogue.

    Use this to find Thermomix recipes by name or ingredients, then pass returned IDs
    to get_recipe_details (for ingredients & steps) or schedule_recipe.

    Args:
        query: Free-text query (e.g. "Risotto", "schnelle Suppe")
        ingredients: Ingredients that must be used, comma- or newline-separated
        max_total_time: Maximum total time in minutes
        max_results: Maximum number of recipes to return (default: 10)
    """
    if not (query or ingredients):
        raise ToolError("Provide a query and/or a list of ingredients.")
    try:
        result = await _get_service().search_recipes(
            query=query,
            ingredients=_split_list(ingredients),
            max_total_time=max_total_time,
            max_results=max_results,
        )
    except Exception as e:
        raise ToolError(f"Search failed: {e}") from e

    if not result.recipes:
        return "No recipes found. Try fewer or more common ingredients."
    lines = [f"Found {len(result.recipes)} recipes:", ""]
    for i, hit in enumerate(result.recipes, 1):
        lines.append(f"{i}. {hit.name}\n   ID: {hit.id} | {hit.url}")
    return "\n".join(lines)


@mcp.tool(annotations=READ_ONLY)
async def get_recipe_details(recipe_id: str) -> str:
    """
    Get the full details of a Cookidoo catalogue recipe: ingredients, steps, times, utensils.
    Great for pulling a recipe's ingredients to add to a grocery cart.

    Args:
        recipe_id: The Cookidoo recipe ID (e.g. "r59322", "r907015")
    """
    try:
        recipe = await _get_service().get_recipe_details(recipe_id)
    except Exception as e:
        raise ToolError(f"Failed to get recipe details: {e}") from e

    lines = [
        f"Name: {recipe.name}",
        f"ID: {recipe.id}",
        f"Servings: {recipe.serving_size}",
        f"Active time: {_minutes(recipe.active_time)}",
        f"Total time: {_minutes(recipe.total_time)}",
        f"Difficulty: {recipe.difficulty}",
    ]
    if recipe.utensils:
        lines.append(f"Utensils: {', '.join(recipe.utensils)}")

    lines += ["", "Ingredients:"]
    for ingredient in recipe.ingredients:
        line = "  - " + " ".join(p for p in (ingredient.description, ingredient.name) if p)
        if ingredient.preparation:
            line += f", {ingredient.preparation}"
        lines.append(line)

    step_number = 0
    for group in recipe.step_groups:
        lines += ["", f"{group.title}:" if group.title else "Steps:"]
        for step in group.recipe_steps:
            step_number += 1
            lines.append(f"{step_number}. {_strip_markup(step.formatted_text)}")

    if recipe.notes:
        lines += ["", "Notes:", *(f"  - {_strip_markup(note)}" for note in recipe.notes)]
    lines += ["", f"URL: {recipe.url}"]
    return "\n".join(lines)


@mcp.tool(annotations=READ_ONLY)
async def list_custom_recipes() -> str:
    """List the custom recipes ('Meine Kreationen') on the user's Cookidoo account."""
    try:
        recipes = await _get_service().list_custom_recipes()
    except Exception as e:
        raise ToolError(f"Failed to list custom recipes: {e}") from e

    if not recipes:
        return "No custom recipes on this account yet."
    return "\n".join(
        f"- {r.name} ({r.serving_size} servings, {_minutes(r.total_time)})\n  ID: {r.id} | {r.url}"
        for r in recipes
    )


@mcp.tool(annotations=READ_ONLY)
async def get_custom_recipe(recipe_id: str) -> str:
    """
    Get one of the user's custom recipes as JSON, in the format expected by
    update_custom_recipe. Steps with Thermomix settings or ingredient links come
    back as structured steps.

    Args:
        recipe_id: The custom recipe ID returned by list_custom_recipes
    """
    try:
        r, instructions = await _get_service().get_custom_recipe(recipe_id)
    except Exception as e:
        raise ToolError(f"Failed to get custom recipe: {e}") from e

    recipe = {
        "name": r.name,
        "ingredients": r.ingredients,
        "steps": [s if isinstance(s, str) else s.model_dump() for s in map(from_raw, instructions)],
        "servings": r.serving_size,
        "prep_time": max(1, round(r.active_time / 60)),
        "total_time": max(1, round(r.total_time / 60)),
        "hints": r.hints or None,
    }
    return f"URL: {r.url}\n\n{json.dumps(recipe, indent=2, ensure_ascii=False)}"


@mcp.tool(annotations=READ_ONLY)
async def generate_recipe_structure(
    name: str,
    ingredients: list[str] | str,
    steps: list[str | Step] | str,
    servings: int = 4,
    prep_time: int = 30,
    total_time: int = 60,
    hints: list[str] | str = "",
) -> str:
    """
    Generate and validate a TM7 Guided Cooking recipe structure ready for upload to Cookidoo.

    Returns a JSON structure to show to the user and then pass to
    upload_custom_recipe or update_custom_recipe.

    Args:
        name: Recipe name (required)
        ingredients: Ingredients with quantities, as a list (or one per line)
        steps: Cooking steps, as a list (or one per line). A step without machine settings
            or ingredient links is plain text. Otherwise it is an object whose text holds one
            {settings} placeholder per entry of settings; the server writes each setting into
            the text (in the account's language, e.g. German) and presets it on the Thermomix.
            A setting's "mode" picks its fields: "manual" (default: time, temperature, speed,
            reverse), "dough", "browning", "steaming", "turbo", "rice_cooker" (TM7), "warm_up",
            "blend". "ingredients" links words of the text to an ingredient line. Example:
            {"text": "Zwiebel und Öl zugeben und {settings} dünsten.", "settings": [{"time": 180,
            "temperature": "120", "speed": "1"}], "ingredients": [{"text": "Zwiebel",
            "ingredient": "1 Zwiebel"}]}
        servings: Number of servings (default: 4, range: 1-20)
        prep_time: Active preparation time in minutes (default: 30)
        total_time: Total time in minutes, at least prep_time (default: 60)
        hints: Optional cooking tips, as a list (or one per line)
    """
    try:
        recipe = CustomRecipe(
            name=name,
            ingredients=_lines(ingredients),
            steps=_steps(steps),
            servings=servings,
            prep_time=prep_time,
            total_time=total_time,
            hints=_lines(hints) or None,
        )
    except ValidationError as e:
        raise ToolError(f"Validation failed: {e}") from e
    return recipe.model_dump_json(indent=2)


@mcp.tool(annotations=WRITE)
async def upload_custom_recipe(recipe_json: str) -> str:
    """
    Create a brand new custom recipe on the user's Cookidoo account (syncs directly to TM7).

    Only call this after the user explicitly approved the recipe.

    Args:
        recipe_json: The validated recipe JSON from generate_recipe_structure
    """
    recipe = _parse_recipe_json(recipe_json)
    try:
        created = await _get_service().create_custom_recipe(recipe)
    except Exception as e:
        raise ToolError(f"Upload failed: {e}") from e
    return f"Recipe '{created.name}' created.\nRecipe ID: {created.id}\nURL: {created.url}"


@mcp.tool(annotations=DESTRUCTIVE)
async def update_custom_recipe(recipe_id: str, recipe_json: str) -> str:
    """
    Replace the content of an existing custom recipe on Cookidoo.

    Get the current version with get_custom_recipe, edit it, show the result to the
    user and only call this after their explicit approval.

    Args:
        recipe_id: The custom recipe ID returned by list_custom_recipes
        recipe_json: The full, validated recipe JSON (same format as upload_custom_recipe)
    """
    recipe = _parse_recipe_json(recipe_json)
    try:
        updated = await _get_service().update_custom_recipe(recipe_id, recipe)
    except Exception as e:
        raise ToolError(f"Update failed: {e}") from e
    return f"Recipe '{updated.name}' updated.\nRecipe ID: {updated.id}\nURL: {updated.url}"


@mcp.tool(annotations=DESTRUCTIVE)
async def delete_custom_recipe(recipe_id: str) -> str:
    """
    Delete one of the user's custom recipes from Cookidoo.

    Only call this after the user explicitly confirmed deletion.

    Args:
        recipe_id: The custom recipe ID returned by list_custom_recipes
    """
    try:
        await _get_service().delete_custom_recipe(recipe_id)
    except Exception as e:
        raise ToolError(f"Delete failed: {e}") from e
    return f"Custom recipe '{recipe_id}' deleted."


@mcp.tool(annotations=READ_ONLY)
async def get_shopping_list(include_owned: bool = False) -> str:
    """
    Read the user's Cookidoo shopping list (recipes, recipe ingredients, and extra items).
    Ideal for copying Cookidoo shopping-list items into a supermarket cart (e.g. Knuspr).

    Args:
        include_owned: Whether to include items already checked off as owned (default: False)
    """
    try:
        snapshot = await _get_service().get_shopping_list()
    except Exception as e:
        raise ToolError(f"Failed to read shopping list: {e}") from e

    ingredients = [item for item in snapshot.ingredients if include_owned or not item.is_owned]
    extras = [item for item in snapshot.additional_items if include_owned or not item.is_owned]

    if not snapshot.recipes and not ingredients and not extras:
        return "The Cookidoo shopping list is currently empty."

    lines: list[str] = []
    if snapshot.recipes:
        lines.append("Recipes on shopping list:")
        for recipe in snapshot.recipes:
            lines.append(f"  - {recipe.name} (ID: {recipe.id})")
        lines.append("")

    if ingredients:
        lines.append("Recipe ingredients to buy:")
        for item in ingredients:
            status = "[x] " if item.is_owned else ""
            qty = f"{item.description} " if item.description else ""
            prep = f", {item.preparation}" if item.preparation else ""
            lines.append(f"  - {status}{qty}{item.name}{prep}".rstrip())
        lines.append("")

    if extras:
        lines.append("Additional items:")
        for item in extras:
            status = "[x] " if item.is_owned else ""
            lines.append(f"  - {status}{item.name}")

    return "\n".join(lines).strip()


@mcp.tool(annotations=WRITE)
async def add_to_shopping_list(
    recipe_ids: list[str] | None = None,
    custom_recipe_ids: list[str] | None = None,
    additional_items: list[str] | None = None,
) -> str:
    """
    Add catalogue recipes, custom recipes, or free-text items to the Cookidoo shopping list.

    Args:
        recipe_ids: Catalogue recipe IDs (e.g. ["r59322"])
        custom_recipe_ids: Custom recipe IDs from list_custom_recipes
        additional_items: Free-text grocery items (e.g. ["Milch", "Brot"])
    """
    if not (recipe_ids or custom_recipe_ids or additional_items):
        raise ToolError(
            "Provide at least one of recipe_ids, custom_recipe_ids, or additional_items."
        )
    try:
        await _get_service().add_to_shopping_list(
            recipe_ids=recipe_ids,
            custom_recipe_ids=custom_recipe_ids,
            additional_items=additional_items,
        )
    except Exception as e:
        raise ToolError(f"Failed to update shopping list: {e}") from e

    parts = []
    if recipe_ids:
        parts.append(f"{len(recipe_ids)} catalogue recipe(s)")
    if custom_recipe_ids:
        parts.append(f"{len(custom_recipe_ids)} custom recipe(s)")
    if additional_items:
        parts.append(f"{len(additional_items)} additional item(s)")
    return f"Added {', '.join(parts)} to the Cookidoo shopping list."


@mcp.tool(annotations=READ_ONLY)
async def get_meal_plan(date: str = "") -> str:
    """
    Get the Cookidoo 'My Week' ('Meine Woche') meal plan for the week containing `date`.
    Pass returned recipe IDs to get_recipe_details or get_custom_recipe to fetch ingredients.

    Args:
        date: Any date in the target week as YYYY-MM-DD (defaults to today)
    """
    target_day = _parse_date(date)
    try:
        days = await _get_service().get_meal_plan(target_day)
    except Exception as e:
        raise ToolError(f"Failed to read meal plan: {e}") from e

    if not days:
        return f"No meal plan entries found for the week of {target_day.isoformat()}."

    lines = [f"Cookidoo My Week (week of {target_day.isoformat()}):", ""]
    has_any = False
    for day in days:
        if not day.recipes:
            continue
        has_any = True
        lines.append(f"{day.title} ({day.id}):")
        for recipe in day.recipes:
            kind = "custom" if recipe.is_custom else "catalogue"
            lines.append(
                f"  - {recipe.name} [{kind}, {_minutes(recipe.total_time)}] (ID: {recipe.id})"
            )
    if not has_any:
        return f"No recipes scheduled for the week of {target_day.isoformat()}."
    return "\n".join(lines)


@mcp.tool(annotations=WRITE)
async def schedule_recipe(
    date: str = "",
    recipe_ids: list[str] | None = None,
    custom_recipe_ids: list[str] | None = None,
) -> str:
    """
    Schedule catalogue and/or custom recipes onto a date in Cookidoo 'My Week' ('Meine Woche').
    Scheduling a recipe for today makes it appear right on the Thermomix TM7 screen ready to cook.

    Args:
        date: Target date as YYYY-MM-DD (defaults to today)
        recipe_ids: Catalogue recipe IDs (e.g. ["r59322"])
        custom_recipe_ids: Custom recipe IDs from list_custom_recipes or upload_custom_recipe
    """
    if not (recipe_ids or custom_recipe_ids):
        raise ToolError("Provide at least one of recipe_ids or custom_recipe_ids.")
    target_day = _parse_date(date)
    try:
        await _get_service().schedule_recipe(
            target_day,
            recipe_ids=recipe_ids,
            custom_recipe_ids=custom_recipe_ids,
        )
    except Exception as e:
        raise ToolError(f"Failed to schedule recipe: {e}") from e

    total = len(recipe_ids or []) + len(custom_recipe_ids or [])
    return f"Scheduled {total} recipe(s) on {target_day.isoformat()} in Cookidoo My Week."


@mcp.tool(annotations=DESTRUCTIVE)
async def remove_from_meal_plan(
    recipe_id: str,
    date: str = "",
    is_custom: bool = False,
) -> str:
    """
    Remove a planned recipe from a date in Cookidoo 'My Week'.

    Args:
        recipe_id: The recipe ID to remove
        date: Scheduled date as YYYY-MM-DD (defaults to today)
        is_custom: Set true if removing a custom recipe ('Meine Kreationen')
    """
    target_day = _parse_date(date)
    try:
        await _get_service().remove_from_meal_plan(target_day, recipe_id, is_custom=is_custom)
    except Exception as e:
        raise ToolError(f"Failed to remove recipe from meal plan: {e}") from e
    return f"Removed recipe '{recipe_id}' from {target_day.isoformat()}."


@mcp.prompt
def create_thermomix_recipe(dish: str, language: str = "de") -> str:
    """
    Guided workflow to write a Thermomix TM7 recipe for a dish and upload it to Cookidoo.

    Args:
        dish: The dish to create, e.g. "Cremiges Pilz-Parmesan-Risotto"
        language: "de", "en", or "fr" (default: "de")
    """
    lang = language.lower()
    if lang.startswith("de"):
        filename = "prompt_DE.md"
    elif lang.startswith("fr"):
        filename = "prompt_FR.md"
    else:
        filename = "prompt.md"
    template = (PROMPTS_DIR / filename).read_text(encoding="utf-8")
    return re.sub(r"\[[^\]]*\]", f'"{dish}"', template, count=1)


if __name__ == "__main__":
    mcp.run()
