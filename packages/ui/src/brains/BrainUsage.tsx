import { type Bot, brainId } from "@bokybot/protocol";

/** Model preset id → the API provider it names (DA-02), so preset bots count too. */
export type PresetProviders = Readonly<Record<string, string>>;

/**
 * The brain a bot picked, as `brainId`; undefined for a bot with none. OB-89: there is no Hub
 * default, so a bot with no harness, model, preset or provider of its own thinks with nothing.
 */
function ownBrain(b: Bot, presets: PresetProviders): string | undefined {
  if (b.brain && b.brain.kind !== "api") return brainId(b.brain);
  const providerId =
    b.model?.providerId ??
    (b.modelPresetId ? presets[b.modelPresetId] : undefined) ??
    b.brain?.providerId;
  return providerId ? `api:${providerId}` : undefined;
}

/** DF-59: the bots that think with brain `id`. */
export function brainUsers(
  id: string,
  all: readonly Bot[],
  presets: PresetProviders = {},
): Bot[] {
  return all.filter((b) => ownBrain(b, presets) === id);
}

const botCount = (n: number) => `${n} bot${n === 1 ? "" : "s"}`;

/** DF-59: how many bots think with this brain. */
export function BrainUsage({
  id,
  bots: all,
  presets,
}: {
  id: string;
  bots: readonly Bot[];
  presets?: PresetProviders;
}) {
  return (
    <p className="text-sm text-muted">
      Used by {botCount(brainUsers(id, all, presets).length)}
    </p>
  );
}
