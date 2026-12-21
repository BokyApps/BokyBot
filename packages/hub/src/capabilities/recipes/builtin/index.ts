/**
 * OB-78b: the recipes the repository ships, read from `builtin/*.json` once at start.
 *
 * They are data, like a recipe Boss writes, and are validated by the same engine. A bad
 * file is skipped with a warning rather than taking the Hub down; the unit test in this
 * directory is what makes sure none is bad in a release (`builtin.test.ts`).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type RecipeEntry, validateRecipe } from "../engine.ts";

export function resolveBuiltinRecipeDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (env.BOKY_RESOURCES_DIR) {
    return join(resolve(env.BOKY_RESOURCES_DIR), "recipes");
  }
  return join(import.meta.dir, ".");
}

/** The directory the JSON files live in, beside this module (or under `BOKY_RESOURCES_DIR/recipes`). */
export const BUILTIN_RECIPE_DIR = resolveBuiltinRecipeDir();

export interface BuiltinRecipeLoad {
  recipes: RecipeEntry[];
  /** Files that did not validate; a release's test keeps this empty. */
  errors: { file: string; errors: string[] }[];
}

/** Every `builtin/*.json`, valid ones as entries; the file name is the recipe id. */
export function loadBuiltinRecipes(
  dir: string = resolveBuiltinRecipeDir(),
): BuiltinRecipeLoad {
  const recipes: RecipeEntry[] = [];
  const errors: BuiltinRecipeLoad["errors"] = [];
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .sort();
  } catch {
    return { recipes, errors: [{ file: dir, errors: ["not readable"] }] };
  }
  for (const file of files) {
    const id = file.slice(0, -".json".length);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) {
      errors.push({ file, errors: ["the file name is not a recipe id"] });
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(join(dir, file), "utf8"));
    } catch {
      errors.push({ file, errors: ["not JSON"] });
      continue;
    }
    const checked = validateRecipe(json);
    if (!checked.ok) {
      errors.push({ file, errors: checked.errors });
      continue;
    }
    recipes.push({ id, recipe: checked.recipe });
  }
  return { recipes, errors };
}
