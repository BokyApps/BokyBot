/**
 * U-12: the avatar builder in the bot form and profile card: a live preview with its
 * 8-state sheet, one drawer per customizable part, Randomize support, and the preset shelf.
 *
 * Supports four avatar styles encoded cleanly into `preset:<code >` without protocol changes:
 * - Human & Robot (`px1-<base36>`, 32x32 pixel art)
 * - Monster (`pxm1-<base36>`, 32x32 pixel art)
 * - Experimental Anime (`an1-<base36>`, smooth non-pixelated layered parts)
 */
import { PixelSprite } from "./BotAvatar.tsx";
import {
  ANIME_ACCS,
  ANIME_BASE,
  ANIME_EYEC,
  ANIME_EYES,
  ANIME_HAIRC,
  ANIME_HAIRS,
  ANIME_HEADS,
  ANIME_MOUTHS,
  ANIME_PRESETS,
  ANIME_SKINS,
  animeStillBackground,
  BASE,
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
  isAnimeParts,
  isMonsterParts,
  MONSTER_BASE,
  MONSTER_EYEC,
  MONSTER_EYES,
  MONSTER_HEADS,
  MONSTER_MARKS,
  MONSTER_MOUTHS,
  MONSTER_PRESETS,
  MONSTER_SKINS,
  MONSTER_TOPC,
  MONSTER_TOPS,
  MOUTHS,
  type Opt,
  type Parts,
  PRESETS,
  ROBOT_MOUTHS,
  randomParts,
  SKINS,
  STATES,
  still,
  WEAR,
} from "./pixel-avatar.ts";

type Swatch = Opt & { c?: string | readonly string[] };
type AvatarKind = "human" | "robot" | "monster" | "anime";

interface Group {
  t: string;
  /** Robots skip it (for human/robot style). */
  human?: true;
  chips?: {
    f: string;
    list: readonly Opt[];
    robotList?: readonly Opt[];
    label: string;
    box?: string;
    animeCrop?: "eyes" | "mouth";
    tweak?: Parts;
  };
  swatches?: {
    f: string;
    list: readonly Swatch[];
    label: string;
    robotList?: readonly Swatch[];
    robotLabel?: string;
    showLabel?: true;
  };
  toggles?: true;
}

const FACE = "6 12 20 20";
const EYE_BOX = "6 14 20 10";

const KIND_OPTS: readonly { k: AvatarKind; n: string; badge?: string }[] = [
  { k: "human", n: "Human" },
  { k: "robot", n: "Robot" },
  { k: "monster", n: "Monster" },
  { k: "anime", n: "Anime", badge: "Beta" },
];

const PIXEL_GROUPS: readonly Group[] = [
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

const MONSTER_GROUPS: readonly Group[] = [
  {
    t: "Horns & hair",
    chips: {
      f: "mtop",
      list: MONSTER_TOPS,
      label: "Horns & hair",
      tweak: { hat: "none" },
    },
    swatches: { f: "mtopc", list: MONSTER_TOPC, label: "Horn / hair color" },
  },
  {
    t: "Eyes",
    chips: {
      f: "meyes",
      list: MONSTER_EYES,
      label: "Eyes",
      box: EYE_BOX,
      tweak: { eyewear: "none" },
    },
    swatches: { f: "meyec", list: MONSTER_EYEC, label: "Eye color" },
  },
  {
    t: "Mouth",
    chips: {
      f: "mmouth",
      list: MONSTER_MOUTHS,
      label: "Mouth",
      box: FACE,
    },
  },
  {
    t: "Markings",
    chips: {
      f: "mmark",
      list: MONSTER_MARKS,
      label: "Markings",
      box: FACE,
    },
  },
  {
    t: "Eyewear",
    chips: {
      f: "eyewear",
      list: WEAR,
      label: "Eyewear",
      box: EYE_BOX,
    },
  },
  {
    t: "Headwear",
    chips: { f: "hat", list: HATS, label: "Headwear" },
    swatches: { f: "hatc", list: HATC, label: "Headwear color" },
  },
];

const ANIME_GROUPS: readonly Group[] = [
  {
    t: "Hair",
    chips: {
      f: "ahair",
      list: ANIME_HAIRS,
      label: "Hairstyle",
      tweak: { aacc: "none" },
    },
    swatches: { f: "ahairc", list: ANIME_HAIRC, label: "Hair color" },
  },
  {
    t: "Eyes",
    chips: {
      f: "aeyes",
      list: ANIME_EYES,
      label: "Eyes",
      animeCrop: "eyes",
      tweak: { aacc: "none" },
    },
    swatches: { f: "aeyec", list: ANIME_EYEC, label: "Eye color" },
  },
  {
    t: "Mouth",
    chips: {
      f: "amouth",
      list: ANIME_MOUTHS,
      label: "Mouth",
      animeCrop: "mouth",
      tweak: { aacc: "none" },
    },
  },
  {
    t: "Accessories",
    chips: {
      f: "aacc",
      list: ANIME_ACCS,
      label: "Accessories",
    },
  },
];

const chip =
  "flex w-20 flex-col items-center gap-1 rounded-card border-2 border-border bg-surface p-1 text-xs aria-pressed:border-accent disabled:opacity-40";

function kindOf(parts: Parts): AvatarKind {
  if (isAnimeParts(parts)) return "anime";
  if (isMonsterParts(parts)) return "monster";
  return parts.robot ? "robot" : "human";
}

function previewForKind(parts: Parts, target: AvatarKind): Parts {
  const current = kindOf(parts);
  if (current === target) return parts;
  if (target === "monster") return MONSTER_BASE;
  if (target === "anime") return ANIME_BASE;
  if (current === "human" || current === "robot") {
    return { ...parts, robot: target === "robot" ? 1 : 0 };
  }
  return { ...BASE, robot: target === "robot" ? 1 : 0 };
}

/** A still thumbnail, pixel-crisp for pixel styles and smooth high-DPI for Anime. */
function Thumb({
  parts,
  box,
  animeCrop,
}: {
  parts: Parts;
  box?: string | undefined;
  animeCrop?: "eyes" | "mouth" | undefined;
}) {
  if (isAnimeParts(parts)) {
    const size = animeCrop === "eyes" ? "h-[34px] w-[64px]" : "size-16";
    const bgSize =
      animeCrop === "eyes"
        ? "180% auto"
        : animeCrop === "mouth"
          ? "210% 210%"
          : "100% 100%";
    const bgPos =
      animeCrop === "eyes"
        ? "50% 54%"
        : animeCrop === "mouth"
          ? "50% 72%"
          : "center";
    return (
      <span
        aria-hidden="true"
        className={`anime-sprite block rounded-sm ${size}`}
        style={{
          backgroundImage: animeStillBackground(parts),
          backgroundSize: bgSize,
          backgroundPosition: bgPos,
        }}
      />
    );
  }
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

function SwatchRow({
  list,
  label,
  value,
  isMetal,
  disabled,
  onPick,
}: {
  list: readonly Swatch[];
  label: string;
  value: string | number | undefined;
  isMetal?: boolean;
  disabled?: boolean;
  onPick: (k: string | number) => void;
}) {
  return (
    <fieldset aria-label={label} className="flex flex-wrap gap-1.5">
      {list.map((o) => {
        const fill = typeof o.c === "string" ? o.c : o.c?.[2];
        const sheen =
          isMetal && Array.isArray(o.c) && o.c[1] && o.c[2] && o.c[3]
            ? `linear-gradient(135deg, ${o.c[3]} 0%, ${o.c[2]} 52%, ${o.c[1]} 100%)`
            : undefined;
        return (
          <button
            key={o.k}
            type="button"
            title={o.n}
            aria-label={`${label}: ${o.n}`}
            aria-pressed={value === o.k}
            disabled={disabled}
            onClick={() => onPick(o.k)}
            className={`min-h-8 min-w-8 rounded-md border-2 border-border px-1 text-xs aria-pressed:border-accent disabled:opacity-40 ${fill ? "" : "bg-surface"}`}
            style={
              fill
                ? {
                    backgroundColor: fill,
                    ...(sheen ? { backgroundImage: sheen } : {}),
                  }
                : undefined
            }
          >
            {fill ? null : o.n}
          </button>
        );
      })}
    </fieldset>
  );
}

export function AvatarBuilder({
  parts,
  onChange,
}: {
  parts: Parts;
  onChange: (parts: Parts) => void;
}) {
  const kind = kindOf(parts);
  const robot = kind === "robot";
  const monster = kind === "monster";
  const anime = kind === "anime";

  // Human/Robot rule: a star over the eye and eyewear don't mix.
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
  const currentCode = encode(parts);
  const activePreset =
    PRESETS.find((p) => encode(p.s) === currentCode) ??
    MONSTER_PRESETS.find((p) => encode(p.s) === currentCode) ??
    ANIME_PRESETS.find((p) => encode(p.s) === currentCode);

  const groups = anime ? ANIME_GROUPS : monster ? MONSTER_GROUPS : PIXEL_GROUPS;

  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className="text-sm text-muted">Avatar</legend>
      <div className="grid min-w-0 gap-3 md:grid-cols-[auto_minmax(0,1fr)] md:items-start">
        <div className="flex flex-col items-center gap-2 rounded-card border border-border bg-bg p-3">
          <PixelSprite
            parts={parts}
            className="size-32 rounded-md bg-surface-2"
          />
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium">
              {activePreset ? activePreset.n : "Your own mix"}
            </p>
            <button
              type="button"
              onClick={() => onChange(randomParts(parts))}
              className="rounded-md border border-border bg-surface px-2 py-0.5 text-xs font-medium text-fg hover:border-accent"
            >
              Randomize
            </button>
          </div>
          {anime ? (
            <p className="text-center text-xs text-muted">
              Experimental non-pixelated Anime builder
            </p>
          ) : null}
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
          <details
            open
            className="rounded-card border border-border bg-bg px-3"
          >
            <summary className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
              Head
            </summary>
            <div className="flex flex-col gap-2 pb-3">
              <fieldset aria-label="Head type" className="flex flex-wrap gap-2">
                {KIND_OPTS.map((o) => {
                  const next = previewForKind(parts, o.k);
                  return (
                    <button
                      key={o.k}
                      type="button"
                      className={chip}
                      aria-label={`Head type: ${o.n}`}
                      aria-pressed={kind === o.k}
                      onClick={() => onChange(next)}
                    >
                      <Thumb parts={next} />
                      <span className="flex items-center gap-1">
                        {o.n}
                        {o.badge ? (
                          <span className="rounded bg-accent/15 px-1 text-[10px] font-medium text-accent">
                            {o.badge}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </fieldset>

              {monster ? (
                <>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted">Monster head</span>
                    <fieldset
                      aria-label="Monster head"
                      className="flex flex-wrap gap-2"
                    >
                      {MONSTER_HEADS.map((o) => (
                        <button
                          key={o.k}
                          type="button"
                          className={chip}
                          aria-label={`Monster head: ${o.n}`}
                          aria-pressed={parts.mhead === o.k}
                          onClick={() => set({ mhead: o.k })}
                        >
                          <Thumb parts={{ ...parts, mhead: o.k }} />
                          {o.n}
                        </button>
                      ))}
                    </fieldset>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted">Monster color</span>
                    <SwatchRow
                      list={MONSTER_SKINS}
                      label="Monster color"
                      value={parts.mskin}
                      onPick={(k) => set({ mskin: k })}
                    />
                  </div>
                </>
              ) : anime ? (
                <>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted">Face shape</span>
                    <fieldset
                      aria-label="Face shape"
                      className="flex flex-wrap gap-2"
                    >
                      {ANIME_HEADS.map((o) => (
                        <button
                          key={o.k}
                          type="button"
                          className={chip}
                          aria-label={`Face shape: ${o.n}`}
                          aria-pressed={parts.ahead === o.k}
                          onClick={() => set({ ahead: o.k })}
                        >
                          <Thumb parts={{ ...parts, ahead: o.k }} />
                          {o.n}
                        </button>
                      ))}
                    </fieldset>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted">Skin tone</span>
                    <SwatchRow
                      list={ANIME_SKINS}
                      label="Skin tone"
                      value={parts.askin}
                      onPick={(k) => set({ askin: k })}
                    />
                  </div>
                </>
              ) : (
                <div className="flex flex-col gap-1">
                  <span className="text-xs text-muted">
                    {robot ? "Chassis" : "Skin tone"}
                  </span>
                  <SwatchRow
                    list={robot ? CHASSIS : SKINS}
                    label={robot ? "Chassis" : "Skin tone"}
                    value={parts.skin}
                    isMetal={robot}
                    onPick={(k) => set({ skin: k })}
                  />
                </div>
              )}
            </div>
          </details>

          {groups.map((g) => {
            const off = !!g.human && robot;
            const { chips: c, swatches: s } = g;
            return (
              <details
                key={`${kind}-${g.t}`}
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
                              animeCrop={c.animeCrop}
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
                      <SwatchRow
                        list={robot && s.robotList ? s.robotList : s.list}
                        label={robot && s.robotLabel ? s.robotLabel : s.label}
                        value={parts[s.f]}
                        isMetal={robot && !!s.robotList}
                        disabled={
                          off ||
                          (s.f === "hatc" &&
                            (parts.hat === "none" || !!hat?.fixed))
                        }
                        onPick={(k) => set({ [s.f]: k })}
                      />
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

      <div className="flex flex-col gap-3">
        <fieldset className="flex flex-wrap gap-2">
          <legend className="mb-1 text-sm text-muted">Presets</legend>
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={chip}
              aria-label={`Load preset ${p.n}`}
              aria-pressed={p === activePreset}
              onClick={() => onChange(p.s)}
            >
              <Thumb parts={p.s} />
              {p.n}
            </button>
          ))}
        </fieldset>

        <fieldset className="flex flex-wrap gap-2">
          <legend className="mb-1 text-sm text-muted">Monster presets</legend>
          {MONSTER_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={chip}
              aria-label={`Load preset ${p.n}`}
              aria-pressed={p === activePreset}
              onClick={() => onChange(p.s)}
            >
              <Thumb parts={p.s} />
              {p.n}
            </button>
          ))}
        </fieldset>

        <fieldset className="flex flex-wrap gap-2">
          <legend className="mb-1 text-sm text-muted">
            Anime presets (Beta)
          </legend>
          {ANIME_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={chip}
              aria-label={`Load preset ${p.n}`}
              aria-pressed={p === activePreset}
              onClick={() => onChange(p.s)}
            >
              <Thumb parts={p.s} />
              {p.n}
            </button>
          ))}
        </fieldset>
      </div>
    </fieldset>
  );
}
