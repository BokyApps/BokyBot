/**
 * U-12: the pixel avatar builder from Sarel's POC (2026-10-12), in the bot form: a preview
 * with its state sheet, one drawer per part, and the preset shelf. It edits a set of parts;
 * the form saves them as the bot's `preset:px1-…` code (`pixel-avatar.ts`).
 *
 * The POC's code box, Randomize and Reset are left out: the bot form's Save is where a look
 * is kept, and no custom uploads in V1.
 */
import { PixelSprite } from "./BotAvatar.tsx";
import {
  BEARDC,
  BEARDS,
  BROWS,
  CHASSIS,
  EYEC,
  EYES,
  encode,
  FLAGS,
  HAIRC,
  HAIRS,
  HATC,
  HATS,
  MOUTHS,
  type Opt,
  type Parts,
  PRESETS,
  ROBOT_MOUTHS,
  SKINS,
  STATES,
  still,
  WEAR,
} from "./pixel-avatar.ts";

type Swatch = Opt & { c?: string | readonly string[] };
interface Group {
  t: string;
  /** Robots skip it. */
  human?: true;
  chips?: {
    f: string;
    list: readonly Opt[];
    /** Robot-specific chip labels/options for the same field. */
    robotList?: readonly Opt[];
    label: string;
    /** The thumbnail's crop, an SVG viewBox; the whole head when absent. */
    box?: string;
    /** What the thumbnail leaves off so the part can be seen. */
    tweak?: Parts;
  };
  swatches?: {
    f: string;
    list: readonly Swatch[];
    label: string;
    /** Robot-specific swatch palette & label for the same field (e.g. metal chassis finishes). */
    robotList?: readonly Swatch[];
    robotLabel?: string;
    /** Subtle visible sub-label above swatches when the section changes meaning by head type. */
    showLabel?: true;
  };
  toggles?: true;
}

const FACE = "6 12 20 20";
const EYE_BOX = "6 14 20 10";
const GROUPS: readonly Group[] = [
  {
    t: "Head",
    chips: {
      f: "robot",
      label: "Head type",
      list: [
        { k: 0, n: "Human" },
        { k: 1, n: "Robot" },
      ],
    },
    swatches: {
      f: "skin",
      list: SKINS,
      label: "Skin tone",
      robotList: CHASSIS,
      robotLabel: "Chassis",
      showLabel: true,
    },
  },
  {
    t: "Hair",
    human: true,
    chips: {
      f: "hair",
      list: HAIRS,
      label: "Hairstyle",
      tweak: { hat: "none", starclip: 0 },
    },
    swatches: { f: "hairc", list: HAIRC, label: "Hair color" },
  },
  {
    t: "Eyes",
    chips: {
      f: "eyes",
      list: EYES,
      label: "Eyes",
      box: EYE_BOX,
      tweak: { eyewear: "none", stareye: 0 },
    },
    swatches: { f: "eyec", list: EYEC, label: "Eye color" },
  },
  {
    t: "Brows",
    human: true,
    chips: {
      f: "brows",
      list: BROWS,
      label: "Eyebrows",
      box: EYE_BOX,
      tweak: { eyewear: "none", stareye: 0, hat: "none" },
    },
  },
  {
    t: "Mouth",
    chips: {
      f: "mouth",
      list: MOUTHS,
      robotList: ROBOT_MOUTHS,
      label: "Mouth",
      box: FACE,
    },
  },
  {
    t: "Facial hair",
    human: true,
    chips: { f: "beard", list: BEARDS, label: "Facial hair", box: FACE },
    swatches: { f: "beardc", list: BEARDC, label: "Facial hair color" },
  },
  {
    t: "Eyewear",
    chips: {
      f: "eyewear",
      list: WEAR,
      label: "Eyewear",
      box: EYE_BOX,
      tweak: { stareye: 0 },
    },
  },
  {
    t: "Headwear",
    chips: { f: "hat", list: HATS, label: "Headwear", tweak: { antenna: 0 } },
    swatches: { f: "hatc", list: HATC, label: "Headwear color" },
  },
  { t: "Extras", toggles: true },
];

const chip =
  "flex w-20 flex-col items-center gap-1 rounded-card border-2 border-border bg-surface p-1 text-xs aria-pressed:border-accent disabled:opacity-40";

/** A still thumbnail, sized to the crop at a whole multiple of its pixels. */
function Thumb({ parts, box }: { parts: Parts; box?: string | undefined }) {
  const size =
    box === EYE_BOX ? "h-[30px] w-[60px]" : box ? "size-[60px]" : "size-16";
  return (
    <span
      aria-hidden="true"
      className={`pixel-sprite block ${size}`}
      style={{ backgroundImage: still(parts, box) }}
    />
  );
}

export function AvatarBuilder({
  parts,
  onChange,
}: {
  parts: Parts;
  onChange: (parts: Parts) => void;
}) {
  const robot = !!parts.robot;
  // The POC's one rule between parts: a star over the eye and eyewear don't mix.
  const set = (patch: Parts) =>
    onChange({
      ...parts,
      ...patch,
      ...(patch.stareye ? { eyewear: "none" } : {}),
      ...(patch.eyewear !== undefined && patch.eyewear !== "none"
        ? { stareye: 0 }
        : {}),
    });
  const hat = HATS.find((h) => h.k === parts.hat);
  const preset = PRESETS.find((p) => encode(p.s) === encode(parts));

  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className="text-sm text-muted">Avatar</legend>
      <div className="grid min-w-0 gap-3 md:grid-cols-[auto_minmax(0,1fr)] md:items-start">
        <div className="flex flex-col items-center gap-2 rounded-card border border-border bg-bg p-3">
          <PixelSprite parts={parts} className="size-32" />
          <p className="text-sm font-medium">
            {preset ? preset.n : "Your own mix"}
          </p>
          <ul aria-label="States" className="grid grid-cols-4 gap-2">
            {STATES.map((st) => (
              <li
                key={st.k}
                title={st.hint}
                className="flex flex-col items-center gap-1 rounded-card border border-border bg-surface p-1 text-xs text-muted"
              >
                <PixelSprite parts={parts} state={st.k} className="size-16" />
                {st.n}
              </li>
            ))}
          </ul>
        </div>

        <div className="flex min-w-0 flex-col gap-2">
          {GROUPS.map((g, i) => {
            const off = !!g.human && robot;
            const { chips: c, swatches: s } = g;
            return (
              <details
                key={g.t}
                open={i === 0}
                className="rounded-card border border-border bg-bg px-3"
              >
                <summary className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
                  {g.t}
                  {off ? (
                    <span className="font-normal text-muted">
                      Robots skip this part.
                    </span>
                  ) : null}
                </summary>
                <div className="flex flex-col gap-2 pb-3">
                  {c ? (
                    <fieldset
                      aria-label={c.label}
                      className="flex flex-wrap gap-2"
                    >
                      {(robot && c.robotList ? c.robotList : c.list).map(
                        (o) => (
                          <button
                            key={o.k}
                            type="button"
                            className={chip}
                            aria-label={`${c.label}: ${o.n}`}
                            aria-pressed={parts[c.f] === o.k}
                            disabled={off}
                            onClick={() => set({ [c.f]: o.k })}
                          >
                            <Thumb
                              box={c.box}
                              parts={{
                                ...parts,
                                ...c.tweak,
                                [c.f]: o.k,
                                ...(c.f === "eyewear" && o.k !== "none"
                                  ? { stareye: 0 }
                                  : {}),
                              }}
                            />
                            {o.n}
                          </button>
                        ),
                      )}
                    </fieldset>
                  ) : null}
                  {s ? (
                    <div className="flex flex-col gap-1">
                      {s.showLabel ? (
                        <span className="text-xs text-muted">
                          {robot && s.robotLabel ? s.robotLabel : s.label}
                        </span>
                      ) : null}
                      <fieldset
                        aria-label={
                          robot && s.robotLabel ? s.robotLabel : s.label
                        }
                        className="flex flex-wrap gap-1.5"
                      >
                        {(robot && s.robotList ? s.robotList : s.list).map(
                          (o) => {
                            const swatchLabel =
                              robot && s.robotLabel ? s.robotLabel : s.label;
                            const isMetal = robot && !!s.robotList;
                            const fill =
                              typeof o.c === "string" ? o.c : o.c?.[2];
                            const sheen =
                              isMetal &&
                              Array.isArray(o.c) &&
                              o.c[1] &&
                              o.c[2] &&
                              o.c[3]
                                ? `linear-gradient(135deg, ${o.c[3]} 0%, ${o.c[2]} 52%, ${o.c[1]} 100%)`
                                : undefined;
                            return (
                              <button
                                key={o.k}
                                type="button"
                                title={o.n}
                                aria-label={`${swatchLabel}: ${o.n}`}
                                aria-pressed={parts[s.f] === o.k}
                                disabled={
                                  off ||
                                  (s.f === "hatc" &&
                                    (parts.hat === "none" || !!hat?.fixed))
                                }
                                onClick={() => set({ [s.f]: o.k })}
                                className={`min-h-8 min-w-8 rounded-md border-2 border-border px-1 text-xs aria-pressed:border-accent disabled:opacity-40 ${fill ? "" : "bg-surface"}`}
                                style={
                                  fill
                                    ? {
                                        backgroundColor: fill,
                                        ...(sheen
                                          ? { backgroundImage: sheen }
                                          : {}),
                                      }
                                    : undefined
                                }
                              >
                                {fill ? null : o.n}
                              </button>
                            );
                          },
                        )}
                      </fieldset>
                    </div>
                  ) : null}
                  {g.toggles ? (
                    <fieldset
                      aria-label="Extras"
                      className="flex flex-wrap gap-2"
                    >
                      {FLAGS.map((o) => {
                        const disabled =
                          (!!o.human && robot) ||
                          (!!o.hair && !robot && parts.hair === "bald");
                        return (
                          <button
                            key={o.k}
                            type="button"
                            aria-pressed={!!parts[o.k] && !disabled}
                            disabled={disabled}
                            onClick={() => set({ [o.k]: parts[o.k] ? 0 : 1 })}
                            className="min-h-11 rounded-card border-2 border-border bg-surface px-3 text-sm aria-pressed:border-accent disabled:opacity-40"
                          >
                            {o.n}
                          </button>
                        );
                      })}
                    </fieldset>
                  ) : null}
                </div>
              </details>
            );
          })}
        </div>
      </div>

      <fieldset className="flex flex-wrap gap-2">
        <legend className="mb-1 text-sm text-muted">Presets</legend>
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className={chip}
            aria-label={`Load preset ${p.n}`}
            aria-pressed={p === preset}
            onClick={() => onChange(p.s)}
          >
            <Thumb parts={p.s} />
            {p.n}
          </button>
        ))}
      </fieldset>
    </fieldset>
  );
}
