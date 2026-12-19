/**
 * What each video model can be given — the board's copy of the catalogue.
 *
 * IT IS RECEIVED, NEVER HARDCODED. The truth lives in
 * `studio/src/models/video-gen-config.ts` next to the registry, and the parent
 * page hands it over on mount (`voidspace:board-models`). A table written out
 * again here would be correct for exactly as long as it took someone to add a
 * model, and the failure would be silent: the board would offer a reference the
 * model cannot read and the user would find out from a bad video.
 *
 * WHY THE BOARD NEEDS IT AT ALL, when generation happens later:
 *
 *  • A model decides which references are even LEGAL. Only some take a distinct
 *    last frame; only some parse `@Image1` tags; only some speak. Attaching a
 *    last frame to a model that ignores it is work the user did for nothing,
 *    and nothing downstream will tell them.
 *  • Duration caps are a STORY constraint, not a technical footnote. "This beat
 *    runs 20 seconds" is a different film on a model that stops at 10.
 *  • The agent has to be able to answer "which model should this shot use?"
 *    with a reason, and the reason is always one of these facts.
 */
import { checkComposition, findBlock, mediaSlots } from './blocks';


export interface ModelCaps {
  id: string;
  label: string;
  /** Registry price for one call, in credits, at the model's first resolution. */
  credits?: number;
  /** Per-second price by resolution, when the model bills that way. */
  pricePerSec?: Record<string, number>;
  locked?: boolean;

  minDurationSec: number;
  maxDurationSec: number;
  /** Discrete lengths the model snaps to. Empty = anything in range. */
  allowedDurations: number[];

  /**
   * Output sizes this model can render, cheapest first.
   *
   * Per-model because they genuinely differ — Seedance 2.5 reaches 1080p, H3
   * reaches 2K, Fast stops at 720p — and because PRICE is keyed on them:
   * `pricePerSec` has one entry per resolution. A shared list would offer sizes
   * half the catalogue cannot render, at prices it does not charge.
   *
   * Empty for models that do not vary by size (and for local recipes), which is
   * the signal to hide the control rather than draw an empty one.
   *
   * OPTIONAL, not required-and-empty: a parent page from before these were sent
   * omits them entirely, and `undefined` is the honest description of that. The
   * readers already treat missing and empty the same way — no picker.
   */
  resolutions?: string[];
  /** Frame shapes the model accepts. Empty ⇒ it decides, so offer nothing. */
  aspectRatios?: string[];

  /** The model generates spoken dialogue itself. */
  nativeDialogue: boolean;
  /** The model generates ambient sound / effects itself. */
  nativeAudio: boolean;
  /** It can be given a voice to imitate (`@Audio1`). */
  acceptsVoiceReference: boolean;
  /** It accepts a distinct END keyframe. */
  supportsLastFrame: boolean;
  /** It reads `@Image1`-style tags in the prompt. */
  usesReferenceTags: boolean;
  /** Capital `Image` (Seedance) or lowercase `image` (Grok). */
  referenceTagSyntax: 'Image' | 'image';

  /**
   * HOW MANY references of each kind this model takes.
   *
   * Separate from `usesReferenceTags`, which only says whether the prompt can
   * ADDRESS a reference. A model that reads tags still has a ceiling — Grok
   * takes 7 images, gpt-image-2 4, nano-banana 14 — and the board had no way to
   * know it, so nothing stopped an agent attaching twelve stills to a shot that
   * would silently carry seven. The surplus is not refused at generation time,
   * it is dropped, and the one that goes missing is as likely as not the one
   * the prompt names by tag.
   *
   * OPTIONAL, because a parent page from before these were sent omits them, and
   * `undefined` is the honest description of that. `refCeilingWarning` treats
   * missing as "don't judge" and 0 as "takes none" — inventing a limit for an
   * older parent would warn about references that are actually fine.
   */
  maxRefImages?: number;
  maxRefVideos?: number;
  maxRefAudios?: number;
  /**
   * 'framesOrRefs': the model takes a first/last frame OR references in one
   * request, never both (MAGI-2). 'mixed' or absent: both can go together.
   * Optional for the same reason as the ceilings: an older parent omits it.
   */
  inputModes?: 'mixed' | 'framesOrRefs';
  /** The model can make a clip from the words alone, with no picture. */
  textOnly?: boolean;
  /** The length sent is a target, not a promise: the clip may come back
   *  shorter or longer (Muse, per Kie's docs). From the model config. */
  lengthIsTarget?: boolean;

  deliveryModes: Array<'first-frame' | 'reference'>;
  defaultDelivery: 'first-frame' | 'reference';

  /**
   * Present when this model runs on ONE OF THE USER'S OWN MACHINES.
   *
   * A local model is not a cheaper cloud model, it is a different kind of thing,
   * and the two facts the card has to carry are both here: it costs nothing, and
   * it can be temporarily impossible. A cloud model is either offered or locked;
   * a local one can be offered, listed, chosen — and still be waiting on a 19 GB
   * download. `ready: false` is not an error state, it is a to-do, and `missing`
   * is the sentence that says what.
   */
  local?: {
    /** The machine, as the user calls it. Already inside `label` too, because a
     *  picker showing two identical rows is a coin flip. */
    nodeName: string;
    recipe: string;
    ready: boolean;
    /** One sentence naming the FIRST thing to fix. Empty when ready. */
    missing?: string;
  };
}

let catalogue: ModelCaps[] = [];
let defaultModelId = '';
let creditsPerUsd: number | null = null;

/** Sent by the parent from its pricing registry; unknown for older hosts. */
export function setCreditConversion(value: unknown): void {
  creditsPerUsd = typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function creditConversion(): number | null { return creditsPerUsd; }

/**
 * Who to tell when the catalogue lands.
 *
 * THIS IS NOT OPTIONAL PLUMBING. The catalogue arrives from the parent page a
 * moment AFTER the canvas has mounted and painted — it is a network fetch away —
 * so by the time it exists, every shot card has already rendered without it.
 * The cards are driven by their block props, and the catalogue is not a prop, so
 * nothing would ever mark them dirty: they sat there reading "Model — not
 * chosen" about shots whose model was plainly set, and no reference showed its
 * @-tag. Measured exactly that before this existed.
 */
const listeners = new Set<() => void>();

export function onModelCatalogue(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Replace the catalogue, and repaint anything that reads it. */
export function setModelCatalogue(models: ModelCaps[], defaultId = ''): void {
  catalogue = models.filter(m => m && typeof m.id === 'string');
  defaultModelId = defaultId || catalogue[0]?.id || '';
  listeners.forEach(fn => {
    try { fn(); } catch { /* one bad listener must not stop the rest repainting */ }
  });
}

export function allModels(): ModelCaps[] {
  return catalogue;
}

export function defaultModel(): string {
  return defaultModelId;
}

export function findModel(id: string | undefined | null): ModelCaps | null {
  if (!id) return null;
  return catalogue.find(m => m.id === id) ?? null;
}

/** The model a shot will actually be generated with — its own, or the default. */
export function effectiveModel(shotModel: string): ModelCaps | null {
  return findModel(shotModel) ?? findModel(defaultModelId);
}

/**
 * WHAT THIS MODEL WILL ACTUALLY TAKE — the card's own question, answered before
 * the user does the work rather than after.
 *
 * ── THE GAP THIS CLOSES ──────────────────────────────────────────────────────
 * Every clip card drew the same three wells — FIRST FRAME, LAST FRAME, MOTION
 * REF — whatever model the shot was set to. Most models take some of that and
 * not the rest: only some accept a distinct end keyframe, only some read
 * `@Image1` tags out of the prompt, only some speak. `checkShot` said so, but it
 * said so AFTERWARDS, as a warning on a card the user had already filled in.
 *
 * That is the wrong end of the interaction. A well is an invitation: drawing one
 * the model cannot read invites somebody to go and find a reference, decide it
 * is right, drag it in — and only then be told it will be ignored. The time is
 * already spent by the time the warning arrives, and being told after the fact
 * that the tool knew all along is the specific thing that makes a tool feel like
 * it is wasting you.
 *
 * ── WHY UNSUPPORTED WELLS ARE SHOWN, NOT HIDDEN ──────────────────────────────
 * Hiding them would stop the wasted work and cost something worse: the user
 * would never learn what the models differ ON. A card with two wells on one
 * model and three on another, with nothing to say why, reads as a bug. So the
 * well stays, visibly not-for-this-model, and says which capability is missing —
 * which turns "why can't I do this" into "so THAT is what changing the model
 * buys me", at the moment they are deciding.
 *
 * A well that ALREADY HOLDS media is never marked away: the reference is really
 * there, it has to stay visible and draggable, and `checkShot` is what explains
 * that it will not survive. Hiding media because the model changed is how a
 * board loses something quietly.
 */
export interface SlotSupport {
  /** False when this model cannot read anything put here. */
  supported: boolean;
  /** One sentence naming the missing capability, and what to do about it.
   *  Empty when supported. */
  why: string;
}

/**
 * Can this model be given media in this named slot?
 *
 * Answers for the CLIP slots only — a graphic's wells come from its block's
 * declared slots and no video model is involved, which is why `rolesFor` takes
 * the block rather than the caps.
 *
 * An unknown model (catalogue still loading, or a shot pointing at something
 * retired) answers YES to everything. A card that greys out its own inputs
 * because a fetch has not landed is worse than one that lets the user work and
 * warns later — and the warning path still exists.
 */
/** Whether a motion clip (a video reference) reaches this model. */
export function takesMotionClip(caps: ModelCaps): boolean {
  return typeof caps.maxRefVideos === 'number' ? caps.maxRefVideos > 0 : caps.usesReferenceTags;
}

export function slotSupport(caps: ModelCaps | null, role: string): SlotSupport {
  const ok: SlotSupport = { supported: true, why: '' };
  if (!caps) return ok;

  switch (role) {
    case 'firstFrame':
      return caps.deliveryModes.includes('first-frame') ? ok : {
        supported: false,
        why: `${caps.label} builds from references rather than from an opening frame, so a `
          + 'first frame here is treated as one more reference. Pick a model with a '
          + 'first-frame mode to pin the exact opening image.',
      };
    case 'lastFrame':
      return caps.supportsLastFrame ? ok : {
        supported: false,
        why: `${caps.label} has no end-frame input — it decides its own last frame. Pick a `
          + 'model that takes one if the shot has to land on a specific image.',
      };
    case 'motionRef':
      // A motion clip is a VIDEO REFERENCE, so the model's clip-reference count
      // decides it (MAGI-2 takes 5 without reading @-tags). Only an older parent
      // that never sent the count falls back to the tag rule.
      return takesMotionClip(caps) ? ok : {
        supported: false,
        why: `${caps.label} takes no clips as references, so a motion clip here would not be `
          + 'sent. Describe the move in What happens instead, or pick a model that takes clips.',
      };
    default:
      return ok;
  }
}

/**
 * The capability facts worth putting ON the card, as short chips.
 *
 * Chosen for what CHANGES WHAT YOU DO: whether you can pin the end, whether
 * references can be pointed at by name, whether the model speaks and makes its
 * own sound, and how long a clip may be. Everything else in `ModelCaps` is
 * either pricing (already shown) or plumbing.
 *
 * `on` drives the styling rather than the wording, so a chip reads the same way
 * whichever answer it carries — "no end frame" is as much a fact worth knowing
 * as "end frame", and a list of only the yeses would leave the user to infer the
 * noes from silence.
 */
export interface CapChip {
  label: string;
  on: boolean;
  title: string;
}

export function capChips(caps: ModelCaps | null): CapChip[] {
  if (!caps) return [];

  const lengths = caps.allowedDurations.length
    ? `${caps.allowedDurations.join(' / ')}s`
    : `${caps.minDurationSec}–${caps.maxDurationSec}s`;

  return [
    {
      label: caps.supportsLastFrame ? 'end frame' : 'no end frame',
      on: caps.supportsLastFrame,
      title: caps.supportsLastFrame
        ? 'Takes a distinct closing keyframe, so the shot can be made to land on an exact image.'
        : 'Decides its own last frame. A LAST FRAME reference cannot be used with this model.',
    },
    {
      label: caps.usesReferenceTags ? '@tags' : 'no @tags',
      on: caps.usesReferenceTags,
      title: caps.usesReferenceTags
        ? `Reads @${caps.referenceTagSyntax}1-style tags, so the prompt can name a specific `
          + 'reference — "she turns, like @Video1".'
        : 'Reads references as a set, with no way to point at one from the prompt.',
    },
    {
      label: caps.nativeDialogue ? 'speaks' : 'silent',
      on: caps.nativeDialogue,
      title: caps.nativeDialogue
        ? 'Generates spoken dialogue itself, on camera, from lines written in SHOT.'
        : 'Makes no speech. Anything in NARRATION is voiced separately and laid over the clip.',
    },
    {
      label: caps.nativeAudio ? 'own sound' : 'no sound',
      on: caps.nativeAudio,
      title: caps.nativeAudio
        ? 'Generates its own ambient sound. Effects you attach are layered on top.'
        : 'Produces picture only — every sound on this shot comes from what you attach.',
    },
    ...(caps.acceptsVoiceReference ? [{
      label: 'voice ref',
      on: true,
      title: 'Can be given a voice to imitate, attached as an audio reference.',
    }] : []),
    { label: lengths, on: true, title: `How long a clip this model will make. ${
      caps.allowedDurations.length
        ? 'It snaps to these lengths — anything else is rounded.'
        : `Anything from ${caps.minDurationSec} to ${caps.maxDurationSec} seconds.`}` },
  ];
}

/**
 * What is wrong with this shot's inputs, given its model.
 *
 * WARNINGS, NOT ERRORS, and that distinction is the whole design. A person
 * arranging a storyboard is thinking, not configuring: refusing a last frame
 * because they have not chosen a model yet would be the tool arguing with them.
 * So nothing is blocked, and the board says plainly what will not survive
 * generation — early, while it is still cheap to change either the reference or
 * the model.
 */
export interface ShotWarning {
  mediaId?: string;
  message: string;
}

/**
 * ROUGHLY WHAT THIS SHOT WILL COST TO GENERATE, in credits.
 *
 * WHY AN ESTIMATE IS WORTH SHOWING AT ALL. The board is where a video is
 * decided, and length is the single biggest lever on price — a 15-second shot
 * on the top tier costs several times a 5-second one on the cheap tier, and
 * nobody discovers that until after they have paid for twelve of them. Showing
 * it beside the duration turns "how long should this be" into a decision with
 * a visible consequence.
 *
 * DELIBERATELY APPROXIMATE, and labelled that way everywhere it is shown. The
 * real charge happens at generation time against the registry, includes
 * resolution and per-image surcharges this cannot know, and may have moved
 * since the catalogue was fetched. A number presented as exact and then billed
 * differently is worse than no number; a `~` is honest and still useful.
 *
 * Returns null when it genuinely cannot be known — no model, or a model with no
 * pricing — rather than guessing zero, which would read as "free".
 */
/**
 * HOW LONG THIS SHOT WILL ACTUALLY RUN, given what is set so far.
 *
 * ONE RULE, used by both the cost estimate and the board's runtime total —
 * they disagreed before, and the board read "3 shots · 17s · ~103 cr" where the
 * 17s ignored a shot the 103 cr had charged for. A summary that contradicts
 * itself is worse than one that is merely approximate.
 *
 * An unset clip runs at its model's minimum, because that is what would be
 * generated if the user pressed go now. An unset graphic runs 5s, which is what
 * the render pipeline uses (`hfDur` in useStudioPipeline). Returns 0 only when
 * nothing can be said at all — no model, no length.
 */
export function plannedSeconds(shot: { kind?: string; model: string; durationSec: number }): number {
  if (shot.kind === 'hyperframes') return shot.durationSec > 0 ? shot.durationSec : 5;
  const caps = effectiveModel(shot.model);
  if (!caps) return shot.durationSec > 0 ? shot.durationSec : 0;
  if (shot.durationSec <= 0) return snapDuration(caps, caps.minDurationSec);
  return snapDuration(caps, shot.durationSec);
}

/**
 * THE LENGTH THIS MODEL WILL ACTUALLY PRODUCE.
 *
 * Clamping to min/max was only half the rule, and the missing half was already
 * described in `ModelCaps`: `allowedDurations` is "discrete lengths the model
 * snaps to". Seedance does 4, 5, 8, 10, 12, 15 — it does not do 7. That list was
 * being reported to the agent by `board_model_catalog` and used by nothing, so
 * a shot planned at 7s was estimated at 7s, totalled at 7s, and sent as 7s, and
 * whatever the provider then did with it — round, refuse, or pick for us — was
 * a surprise arriving after the charge.
 *
 * NEAREST, WITH TIES GOING UP. A tie means the user's intent sits exactly
 * between two lengths, and of the two only the longer one can still be trimmed
 * on the timeline; the shorter one is gone. So the tie-break is the recoverable
 * direction rather than the cheaper one.
 *
 * Applied inside `plannedSeconds` so the cost estimate, the board's runtime
 * total, the card's warnings and the generation request all say the same number.
 * They have disagreed before, and a summary that contradicts itself is worse
 * than one that is merely approximate.
 */
export function snapDuration(caps: ModelCaps, wanted: number): number {
  const inRange = Math.max(caps.minDurationSec, Math.min(caps.maxDurationSec, wanted));
  if (!caps.allowedDurations.length) return inRange;

  let best = caps.allowedDurations[0]!;
  for (const d of caps.allowedDurations) {
    const closer = Math.abs(d - inRange) < Math.abs(best - inRange);
    const tie = Math.abs(d - inRange) === Math.abs(best - inRange);
    if (closer || (tie && d > best)) best = d;
  }
  return best;
}

/**
 * The size this shot will actually render at.
 *
 * A shot stores `''` until someone picks, and `''` is not a size — so every
 * reader would otherwise have to decide for itself what unset means, and they
 * would not agree. The model's FIRST resolution is the answer, because that is
 * already what `pricePerSec`, the server's `gen-frame` and every existing caller
 * treat as the default; picking anything else here would quote one size and
 * render another.
 *
 * A stored value that the model does not offer is discarded rather than
 * honoured. Models change under saved boards — Fast has no 1080p — and a shot
 * asking for a size its model cannot make is a generation that fails at the
 * provider rather than at the picker.
 */
export function resolutionFor(
  shot: { resolution?: string; model: string },
  caps?: ModelCaps | null,
): string {
  const m = caps ?? effectiveModel(shot.model);
  const offered = m?.resolutions ?? [];
  if (!offered.length) return '';
  const want = (shot.resolution ?? '').trim();
  return want && offered.includes(want) ? want : offered[0];
}

/** Same rule for the frame shape. */
export function aspectFor(
  shot: { aspect?: string; model: string },
  caps?: ModelCaps | null,
): string {
  const m = caps ?? effectiveModel(shot.model);
  const offered = m?.aspectRatios ?? [];
  if (!offered.length) return '';
  const want = (shot.aspect ?? '').trim();
  return want && offered.includes(want) ? want : offered[0];
}

export function estimateShotCredits(
  shot: { kind?: string; model: string; durationSec: number; resolution?: string },
): number | null {
  // A composition is RENDERED, not generated. There is no model call to bill.
  if (shot.kind === 'hyperframes') return 0;

  const caps = effectiveModel(shot.model);
  if (!caps) return null;

  // A LOCAL MODEL IS FREE, and that is zero rather than "unknown". Falling
  // through would reach `return null` — the catalogue sends `credits: 0` and
  // `pricePerSec: {}`, neither of which passes the `> 0` guards below — and the
  // card would then print nothing at all where "no gen cost" belongs. Silence
  // reads as a missing price, not as a free one.
  if (caps.local) return 0;

  // Not planned yet: priced at the model's shortest allowed clip, which is the
  // floor rather than a guess at what they will choose. See `plannedSeconds`.
  const seconds = plannedSeconds(shot);

  // PRICE THE SIZE THEY CHOSE. This used to take the first entry of
  // `pricePerSec` unconditionally, which was right while nobody could choose —
  // and became a card quoting 480p over a shot set to render at 1080p, off by
  // more than 4× on Seedance 2.5. `resolutionFor` falls back to that same first
  // entry, so an unset shot is priced exactly as before.
  const rate = caps.pricePerSec?.[resolutionFor(shot, caps)];
  const perSec = typeof rate === 'number' ? rate : Object.values(caps.pricePerSec ?? {})[0];
  if (typeof perSec === 'number' && perSec > 0) return Math.round(perSec * seconds * 100) / 100;
  // Flat-priced models bill per call regardless of length.
  if (typeof caps.credits === 'number' && caps.credits > 0) return caps.credits;
  return null;
}

/** `12.5` → `~13 cr`. Rounded, because an estimate that reads as exact lies. */
export function formatCredits(credits: number | null): string {
  if (credits === null) return '';
  if (credits === 0) return 'no gen cost';
  return `~${credits < 10 ? credits.toFixed(1) : Math.round(credits)} cr`;
}

export function checkShot(
  shot: {
    kind?: string;
    model: string;
    durationSec: number;
    voiceover: string;
    composition?: string;
    compositionVars?: Record<string, string>;
    action?: string;
    camera?: string;
    inputMode?: string;
    media: Array<{ id: string; role: string; kind: string }>;
  },
): ShotWarning[] {
  /**
   * A GRAPHIC IS NOT GENERATED, so none of the model warnings apply — it has no
   * end-frame input to lack and no clip cap to exceed. Warning about them would
   * be reporting problems with a model this shot will never use. What CAN be
   * wrong with it is about the block, and that lives in `checkComposition`.
   */
  if (shot.kind === 'hyperframes') {
    const out: ShotWarning[] = [];
    if (!shot.composition) {
      out.push({
        message: 'No block chosen yet — pick one from the library, or say what this graphic '
          + 'should show and I will find one that fits.',
      });
    }
    out.push(...checkComposition({
      composition: shot.composition ?? '',
      compositionVars: shot.compositionVars,
      // Which media slots the shot has actually filled, so a well that HAS a
      // picture is not reported as still wanting one.
      filledMedia: shot.media.map(m => String(m.role)),
    }).map(message => ({ message })));

    /**
     * A REFERENCE THAT IS NOT IN ANY SLOT does nothing to a graphic — the
     * composition lays out what its slots name and ignores the rest. Naming the
     * legal slots turns "why is my picture missing" into one click.
     */
    const block = findBlock(shot.composition ?? '');
    const wanted = mediaSlots(block).map(sl => sl.key);
    const stranded = shot.media.filter(m =>
      m.kind !== 'audio' && m.role !== 'reference' && !wanted.includes(String(m.role)));
    if (wanted.length && stranded.length) {
      out.push({
        mediaId: stranded[0].id,
        message: `That reference is tagged "${stranded[0].role}", which `
          + `${shot.composition} has no slot for. It wants ${wanted.join(', ')} — retag it, or it `
          + 'will not appear.',
      });
    }
    return out;
  }

  const caps = effectiveModel(shot.model);
  if (!caps) return [];
  const out: ShotWarning[] = [];

  /**
   * A LOCAL MODEL THAT CANNOT RUN YET, said here rather than at generation time.
   *
   * This is the whole argument for warnings-not-errors applied to hardware. The
   * user picks a model on the card, and the card is where they find out that the
   * machine needs a 19 GB file — while it is still cheap to either go and get it
   * or pick something else. Discovering it after pressing Generate, having
   * arranged twelve shots around it, is the same information delivered at the
   * worst possible moment.
   *
   * First in the list, because nothing else about the shot matters until the
   * model can actually run.
   */
  if (caps.local && !caps.local.ready) {
    out.push({
      message: `${caps.label} is not ready on ${caps.local.nodeName}. `
        + (caps.local.missing || 'It needs setting up before this shot can be generated.'),
    });
  }

  for (const m of shot.media) {
    // With a known clip count, the ceiling warning below says it better.
    if (m.role === 'motionRef' && caps.maxRefVideos === undefined && !caps.usesReferenceTags) {
      out.push({
        mediaId: m.id,
        message: `${caps.label} does not read tagged references, so this motion reference `
          + 'cannot be pointed at from the prompt.',
      });
    }
    if (m.kind === 'audio' && m.role === 'sfx' && caps.nativeAudio) {
      out.push({
        mediaId: m.id,
        message: `${caps.label} generates its own ambient sound — this effect will be layered `
          + 'on top rather than replacing it.',
      });
    }
  }

  /**
   * THERE WAS A WARNING HERE, and removing it is the point.
   *
   * It fired when a NARRATION was written against a model with no native
   * dialogue: "this line will be voiced separately with TTS and laid over the
   * clip". Every word of that is true — and it is true on EVERY model, because
   * a narration is a separate track by definition ("spoken separately, not by
   * the video", says the field itself). Flagging it only on some models framed
   * the normal case as a problem, and implied that on a speaking model the
   * narrator would be performed on camera instead, which is not something
   * anybody wants a narrator to be.
   *
   * A warning that fires on correct work teaches people to ignore warnings.
   */

  /**
   * MORE REFERENCES THAN THE MODEL TAKES — the one over-attaching is silent about.
   *
   * Every other warning here is about a reference the model cannot USE. This one
   * is about references it would use and never receives: the surplus is dropped
   * on the way to the model, not refused, so the shot generates, looks wrong in
   * a way nobody can point at, and has already been paid for.
   *
   * COUNTED PER KIND ACROSS THE WHOLE SHOT, not per role, because that is how
   * `referenceTag` numbers them and how the generation step packs them — an
   * image is an image whether it is the first frame, the last frame or a plain
   * reference. Counting only `role === 'reference'` would clear a shot carrying
   * a first frame, a last frame and six references on a model that takes seven.
   *
   * WHICH ONES SURVIVE is worth saying, and is knowable: numbering is list
   * order, so it is the first N that arrive and the tail that vanishes. That
   * turns "too many" into an instruction — drop one, or reorder so the one that
   * matters is not last.
   */
  for (const [kind, max, noun] of [
    ['image', caps.maxRefImages, 'image'],
    ['video', caps.maxRefVideos, 'video reference'],
    ['audio', caps.maxRefAudios, 'audio reference'],
  ] as const) {
    // `undefined` ⇒ an older parent that never sent the ceilings. Say nothing
    // rather than invent one; 0 is a real answer and does get warned about.
    if (typeof max !== 'number') continue;
    // What is SENT (sound effects and music are the edit's, never the model's).
    const of = generationMedia(shot, caps).sent.filter(m => m.kind === kind);
    if (of.length <= max) continue;
    const dropped = of.slice(max);
    out.push({
      mediaId: dropped[0]?.id,
      message: max === 0
        ? `${caps.label} takes no ${noun}s, so ${of.length === 1 ? 'this one' : `these ${of.length}`} `
          + 'will be ignored. Pick a model that reads them, or remove them.'
        : `${caps.label} takes ${max} ${noun}${max === 1 ? '' : 's'} and this shot has `
          + `${of.length}. The first ${max} are sent in list order; the last `
          + `${dropped.length} will be dropped silently at generation. Remove `
          + `${dropped.length === 1 ? 'one' : `${dropped.length}`}, or reorder so the ones that `
          + 'matter come first.',
    });
  }

  if (shot.durationSec > 0 && shot.durationSec > caps.maxDurationSec) {
    out.push({
      message: `${caps.label} caps a clip at ${caps.maxDurationSec}s, so ${shot.durationSec}s `
        + 'will be cut short. Split the beat in two, or pick a model with a longer cap.',
    });
  }

  // The prompt is sent exactly as written (19 Dec 2026), so nothing the card
  // does not show may be assumed: same check the Generate request refuses on.
  for (const p of inputProblems(shot, caps)) out.push({ message: p.message });
  const picture = needsPicture(shot, caps);
  if (picture) out.push({ message: picture });

  return out;
}

type ShotText = {
  action?: string;
  camera?: string;
  inputMode?: string;
  media: ReadonlyArray<{ id: string; role: string; kind: string }>;
};

/**
 * HOW EACH MODEL TAKES A BOARD SHOT'S INPUTS — what the server's `buildInput`
 * actually sends (checked model by model, on the server's side, by
 * Voidspace-Website main/composables/studio/board-shot-delivery.test.ts):
 *
 *   refsAll        Muse: frames, images, videos, audio all ride as references;
 *                  a frame must be named in the prompt ("@Image1 is the first frame").
 *   seedance       first (+ last) frame alone: their own fields. With anything
 *                  else (images, video, audio, narration) or a last frame without
 *                  a first, everything rides as references, frames named.
 *   firstOrRefs    Grok: a first frame alone, or references. With references the
 *                  first frame is one more untagged reference, so it is refused.
 *   firstOnly      Kling, local models: the first frame and nothing else.
 *   framesOrRefs   MAGI-2, HappyWan: one side; the card shows the other as kept.
 *   unsupported    MiniMax H3: the server has no request shape for it.
 */
type Delivery = 'refsAll' | 'seedance' | 'firstOrRefs' | 'firstOnly' | 'framesOrRefs' | 'unsupported' | 'unknown';

export function deliveryOf(caps: ModelCaps): Delivery {
  const id = caps.id;
  if (id === 'muse/video-2-0') return 'refsAll';
  if (/^bytedance\/seedance-2/.test(id)) return 'seedance';
  if (/^grok-imagine/.test(id)) return 'firstOrRefs';
  if (/^kling\//.test(id) || id.startsWith('local:') || caps.local) return 'firstOnly';
  if (/^minimax-h3\//.test(id)) return 'unsupported';
  if (inputModesOf(caps) === 'framesOrRefs') return 'framesOrRefs';
  return 'unknown';
}

export type InputProblem = { reason: string; message: string };

/**
 * EVERYTHING ON THE CARD IS SENT AS SHOWN, OR THIS SAYS WHY NOT. One list for
 * the card's warnings and the Generate refusal (before any charge), so the two
 * cannot disagree. Founder, 19 Dec 2026: "show error, dont assume anything".
 */
export function inputProblems(shot: ShotText, caps: ModelCaps | null): InputProblem[] {
  if (!caps) return [];
  const how = deliveryOf(caps);
  const label = caps.label;
  if (how === 'unsupported') {
    return [{ reason: 'model_not_wired', message: `${label} cannot make a clip from a board shot yet. Pick another model.` }];
  }
  const sent = generationMedia(shot, caps).sent;
  const first = sent.find(m => m.kind === 'image' && m.role === 'firstFrame');
  const last = sent.find(m => m.kind === 'image' && m.role === 'lastFrame');
  const others = sent.filter(m => m !== first && m !== last);
  const tag = (m: { id: string }) => referenceTag(caps, sent, m.id);
  const paren = (m: { id: string }) => (tag(m) ? ` (${tag(m)})` : '');
  const what = (m: { id: string; kind: string; role: string }) =>
    `the ${m.role === 'narration' ? 'narration' : m.role === 'dialogue' ? 'dialogue track'
      : m.role === 'lastFrame' ? 'last frame' : `reference ${m.kind === 'image' ? 'image' : m.kind}`}${paren(m)}`;
  const out: InputProblem[] = [];

  if (how === 'firstOnly') {
    const ignored = sent.filter(m => m !== first);
    if (ignored.length) {
      out.push({
        reason: 'input_ignored',
        message: `${label} uses only a first frame, so it would ignore ${ignored.map(what).join(', ')}. `
          + `Remove ${ignored.length === 1 ? 'it' : 'them'}, or pick a model that takes `
          + `${ignored.every(m => m === last) ? 'a last frame' : 'references'}.`,
      });
    }
    return out;
  }

  if (last && !caps.supportsLastFrame) {
    out.push({
      reason: 'input_ignored',
      message: `${label} uses only a first frame, so it would ignore the last frame${paren(last)}. `
        + 'Remove it, or pick a model that takes a last frame.',
    });
  }
  if (how === 'framesOrRefs' && last && !first) {
    out.push({
      reason: 'input_ignored',
      message: `${label} needs a first frame to use a last frame${paren(last)}. Add a first frame, or remove the last frame.`,
    });
  }
  if (first && how === 'firstOrRefs' && others.length) {
    out.push({
      reason: 'frame_or_references',
      message: `${label} takes a first frame or references, not both: with references, the first frame is just `
        + 'one more reference and the clip does not open on it. Remove the references, or remove the first frame.',
    });
  }

  // A frame that rides as a reference image is only a frame if the prompt says so.
  const asReference = how === 'refsAll' || (how === 'seedance' && (others.length > 0 || (!!last && !first)));
  if (asReference) {
    const text = [shot.action ?? '', shot.camera ?? ''].join(' ');
    for (const [frame, word] of [[first, 'first'], [last, 'last']] as const) {
      if (!frame) continue;
      const t = tag(frame);
      if (t && !new RegExp(`${t}(?!\\d)`).test(text)) {
        out.push({
          reason: 'frame_not_in_prompt',
          message: `This shot has a ${word} frame (${t}), but its prompt never says so, so ${label} `
            + `would treat it as an ordinary reference. Add "${t} is the ${word} frame" to the prompt, `
            + 'or remove the frame.',
        });
      }
    }
  }
  return out;
}

/**
 * NO PICTURE ON A MODEL THAT NEEDS ONE. Elsewhere a first frame is made (and
 * charged) from the prompt without asking; a board shot refuses instead
 * (`verbatimPrompt` in useStudioMediaGenerator). A CONTINUOUS / BRIDGED shot
 * gets its frame from the previous clip, so it is left alone.
 */
export function needsPicture(shot: ShotText, caps: ModelCaps | null): string {
  if (!caps || isTextOnly(caps)) return '';
  if (/^\s*(continuous|bridged)\b/i.test(shot.camera ?? '')) return '';
  if (generationMedia(shot, caps).sent.some(m => m.kind === 'image')) return '';
  return `${caps.label} needs a picture to start from. Add a first frame or a reference image to this `
    + 'shot, or pick a model that works from words alone.';
}

/**
 * The positional tag a reference carries in the prompt — `@Image2`, `@Video1`.
 *
 * NUMBERED PER KIND, IN LIST ORDER, which is the contract the generation step
 * already implements (`useStudioPipeline`: "@-numbering is array-index based
 * server-side, so list order == @Image order"). Getting this wrong is not a
 * cosmetic slip: the prompt would talk about @Image2 while the model was handed
 * something else there.
 *
 * Returns '' for a model that does not read tags, so the caller writes nothing
 * rather than writing something the model will choke on.
 */
export function referenceTag(
  caps: ModelCaps | null,
  media: Array<{ id: string; kind: string }>,
  mediaId: string,
): string {
  if (!caps?.usesReferenceTags) return '';
  const target = media.find(m => m.id === mediaId);
  if (!target) return '';
  const slot = target.kind === 'image' ? caps.referenceTagSyntax
    : target.kind === 'video' ? 'Video'
      : 'Audio';
  const n = media.filter(m => m.kind === target.kind).findIndex(m => m.id === mediaId) + 1;
  return n > 0 ? `@${slot}${n}` : '';
}

// ── THE SHOT CARD'S OWN READING OF A MODEL ──────────────────────────────────
//
// The card shows only what the chosen model can take, so every decision about
// what to draw lives here, as small pure functions the tests can pin, rather
// than as conditions scattered through the template.
//
// The contract fields (`inputModes`, `textOnly`, the reference ceilings) are
// optional on `ModelCaps`, so a parent page that does not send them yet gets
// the safe answer: everything mixes, nothing is assumed about text-only.

export type CardInputMode = 'frames' | 'refs';

/** 'framesOrRefs' when the card has to offer a Frames | References switch. */
export function inputModesOf(caps: ModelCaps | null): 'mixed' | 'framesOrRefs' {
  return caps?.inputModes === 'framesOrRefs' ? 'framesOrRefs' : 'mixed';
}

/** True when the model can make a clip from words alone. */
export function isTextOnly(caps: ModelCaps | null): boolean {
  return caps?.textOnly === true;
}

/** Whether the model takes an opening frame. Unknown model: yes. */
export function takesFirstFrame(caps: ModelCaps | null): boolean {
  return !caps || caps.deliveryModes.includes('first-frame');
}

/** Whether the model takes a closing frame. Unknown model: yes. */
export function takesLastFrame(caps: ModelCaps | null): boolean {
  return !caps || !!caps.supportsLastFrame;
}

export type RefKindOfMedia = 'image' | 'video' | 'audio';

/**
 * How many of this kind the model takes as references. `undefined` when the
 * parent never said (older host), which the card treats as "don't judge".
 */
export function refLimit(caps: ModelCaps | null, kind: RefKindOfMedia): number | undefined {
  if (!caps) return undefined;
  const v = kind === 'image' ? caps.maxRefImages : kind === 'video' ? caps.maxRefVideos : caps.maxRefAudios;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** The kinds a reference tray may offer for this model, in tray order. */
export function refKindsTaken(caps: ModelCaps | null): RefKindOfMedia[] {
  const kinds: RefKindOfMedia[] = ['image', 'video', 'audio'];
  // Nothing known about ceilings at all: offer everything rather than nothing.
  if (!caps || kinds.every(k => refLimit(caps, k) === undefined)) {
    return caps && !caps.deliveryModes.includes('reference') && !caps.usesReferenceTags
      ? []
      : kinds;
  }
  return kinds.filter(k => (refLimit(caps, k) ?? 0) > 0);
}

/** True for media that is laid into the edit rather than handed to the model. */
export function isEditOnlyAudio(m: { kind: string; role: string }): boolean {
  return m.kind === 'audio' && (m.role === 'sfx' || m.role === 'bgm');
}

/** True for a role that fills a frame slot. */
export function isFrameRole(role: string): boolean {
  return role === 'firstFrame' || role === 'lastFrame';
}

/**
 * Frames or references, for a shot on a 'framesOrRefs' model. `null` on a model
 * that mixes them, where both are shown and there is nothing to choose.
 *
 * Unchosen resolves from what the shot holds: frames win if there are any, then
 * references, then frames (the common way to start a shot).
 */
export function resolveInputMode(
  shot: { inputMode?: string; media: ReadonlyArray<{ kind: string; role: string }> },
  caps: ModelCaps | null,
): CardInputMode | null {
  if (inputModesOf(caps) !== 'framesOrRefs') return null;
  if (shot.inputMode === 'frames' || shot.inputMode === 'refs') return shot.inputMode;
  if (shot.media.some(m => isFrameRole(m.role))) return 'frames';
  if (shot.media.some(m => !isFrameRole(m.role) && !isEditOnlyAudio(m))) return 'refs';
  return 'frames';
}

/**
 * THE MEDIA THAT WILL ACTUALLY GO TO THE MODEL, given the mode.
 *
 * One rule for the card (what it counts and warns about) and the generation
 * request (what it sends), so the card never promises a reference the request
 * leaves out. Edit-only audio (effects, music) never goes to the model.
 * Mirrors `board-shot-gen-input` in agent/rpc.ts.
 */
export function sentMedia<T extends { kind: string; role: string }>(
  shot: { inputMode?: string; media: ReadonlyArray<T> },
  caps: ModelCaps | null,
): T[] {
  const mode = resolveInputMode(shot, caps);
  return shot.media.filter(m => {
    if (isEditOnlyAudio(m)) return false;
    // The scene's narration or dialogue still rides in frames mode: it sizes
    // the clip (same rule as board-shot-gen-input).
    if (mode === 'frames') return isFrameRole(m.role) || m.role === 'narration' || m.role === 'dialogue';
    if (mode === 'refs') return !isFrameRole(m.role);
    return true;
  });
}

/**
 * THE ORDER A MODEL RECEIVES A SHOT'S REFERENCES IN, and so the order the
 * `@Image1` / `@Audio1` tags are numbered from.
 */
export const GENERATION_ROLE_ORDER: readonly string[] = [
  'narration', 'dialogue',
  'firstFrame', 'lastFrame', 'motionRef',
  'background', 'figure', 'inset', 'logo', 'texture',
  'reference', 'sfx', 'bgm',
];

/**
 * EXACTLY THE MEDIA A GENERATION SENDS, IN THE ORDER IT SENDS THEM.
 *
 * One rule for the Generate request (`voidspace:board-shot-gen-input`) and for
 * every tag the card, the media inspector and the agent's digest show. Since
 * 19 Dec 2026 the prompt goes to the model exactly as written on the card (no
 * legend is added), so the tag a tile shows must be the slot the model really
 * gets, or "@Image2 walks in" points at the wrong picture.
 *
 * `inputMode` is what the request carries: the shot's own choice wins; unchosen
 * on a frames-or-references model it resolves the way the card shows it.
 */
export function generationMedia<T extends { id: string; kind: string; role: string }>(
  shot: { inputMode?: string; media: ReadonlyArray<T> },
  caps: ModelCaps | null,
): { inputMode: CardInputMode | undefined; sent: T[] } {
  const ordered = shot.media
    .filter(m => m.role !== 'sfx' && m.role !== 'bgm')
    .sort((a, b) => GENERATION_ROLE_ORDER.indexOf(a.role) - GENERATION_ROLE_ORDER.indexOf(b.role));
  const isSync = (role: string) => role === 'narration' || role === 'dialogue';
  const chosen = shot.inputMode;
  const inputMode: CardInputMode | undefined = chosen === 'frames' || chosen === 'refs'
    ? chosen
    : inputModesOf(caps) === 'framesOrRefs' && ordered.length
      ? (ordered.some(m => isFrameRole(m.role)) ? 'frames' : 'refs')
      : undefined;
  const sent = inputMode === 'frames'
    ? ordered.filter(m => isFrameRole(m.role) || isSync(m.role))
    : inputMode === 'refs'
      ? ordered.filter(m => !isFrameRole(m.role))
      : ordered;
  return { inputMode, sent };
}

/** The tag the model will know this media by, '' when it is not sent or the model reads no tags. */
export function generationTag(
  shot: { inputMode?: string; media: ReadonlyArray<{ id: string; kind: string; role: string }> },
  caps: ModelCaps | null,
  mediaId: string,
): string {
  return referenceTag(caps, generationMedia(shot, caps).sent, mediaId);
}

/** Seconds offered as chips. The model's own list, or a short spread of its range. */
export function lengthChoices(caps: ModelCaps | null): number[] {
  if (!caps) return [4, 5, 6, 8, 10];
  if (caps.allowedDurations.length) return [...caps.allowedDurations].sort((a, b) => a - b);
  const lo = Math.max(1, Math.ceil(caps.minDurationSec || 1));
  const hi = Math.max(lo, Math.floor(caps.maxDurationSec || lo));
  if (hi - lo <= 11) return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  const nice = [lo, 5, 6, 8, 10, 12, 15, 20, 25, 30, 45, 60, 90, 120, hi];
  return [...new Set(nice.filter(n => n >= lo && n <= hi))].sort((a, b) => a - b);
}

/** Lengths offered for a graphic, which renders exactly as long as it is told. */
export const GRAPHIC_LENGTHS: readonly number[] = [3, 4, 5, 6, 8, 10, 12, 15, 20];

/** The price rate for a model, as the sheet shows it: "11.5 cr/s", "40 cr a clip", "Free". */
export function priceLine(caps: ModelCaps | null, resolution = ''): string {
  if (!caps) return '';
  if (caps.local) return 'Free';
  const size = priceSize(caps, resolution);
  const rate = size ? caps.pricePerSec?.[size] : undefined;
  if (typeof rate === 'number' && rate > 0) {
    return `${rate >= 100 ? Math.round(rate) : Math.round(rate * 10) / 10} cr/s`;
  }
  if (typeof caps.credits === 'number' && caps.credits > 0) return `${Math.round(caps.credits)} cr a clip`;
  return '';
}

/**
 * The resolution `priceLine` is quoting, or '' when the price does not depend on
 * one. Shown under the price so "10.9 cr/s" (Seedance at 480p) is never read
 * against "9.2 cr/s" (MAGI-2, 1080p only) as if they bought the same thing. The
 * asked-for size when the model prices it, else its first priced size.
 */
export function priceSize(caps: ModelCaps | null, resolution = ''): string {
  if (!caps || caps.local) return '';
  const rates = caps.pricePerSec ?? {};
  if (typeof rates[resolution] === 'number' && rates[resolution]! > 0) return resolution;
  return Object.keys(rates).find(r => typeof rates[r] === 'number' && rates[r]! > 0) ?? '';
}

/** One plain line about a model: "Up to 30 s, 480p–1080p, with its own sound". */
export function modelLine(caps: ModelCaps): string {
  if (caps.local && !caps.local.ready) return caps.local.missing || `Not set up on ${caps.local.nodeName} yet`;
  const parts = [`Up to ${caps.maxDurationSec} s`];
  const res = caps.resolutions ?? [];
  if (res.length) parts.push(res.length > 1 ? `${res[0]}–${res[res.length - 1]}` : res[0]!);
  parts.push(caps.nativeAudio || caps.nativeDialogue ? 'with its own sound' : 'no sound');
  if (caps.locked) parts.push('needs Plus');
  return parts.join(', ');
}

/** A price for the Generate button: "74 cr", "Free", or '' when unknown. */
export function buttonPrice(credits: number | null): string {
  if (credits === null) return '';
  if (credits === 0) return 'Free';
  return `${credits < 10 ? Math.round(credits * 10) / 10 : Math.round(credits)} cr`;
}

/** `'16:9'` → 1.777…, or null for anything that is not a ratio. */
export function ratioOf(aspect: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*$/.exec(aspect || '');
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  return w > 0 && h > 0 ? w / h : null;
}

/** The option closest in shape to a picture's own ratio. */
export function closestAspect(ratio: number, options: readonly string[]): string {
  let best = '';
  let gap = Infinity;
  for (const o of options) {
    const r = ratioOf(o);
    if (!r) continue;
    const d = Math.abs(Math.log(r) - Math.log(ratio));
    if (d < gap) { gap = d; best = o; }
  }
  return best;
}

function shapeWord(ratio: number): string {
  if (ratio > 1.08) return 'wide';
  if (ratio < 0.92) return 'tall';
  return 'square';
}

/** What the card offers to fix a note with. */
export type NoteFix =
  | { kind: 'aspect'; value: string }
  | { kind: 'duration'; value: number }
  | { kind: 'remove'; mediaId: string };

/** One problem, in one plain sentence, with at most one fix. */
export interface CardNote {
  text: string;
  fix?: NoteFix & { label: string };
}

const KIND_NOUN: Record<RefKindOfMedia, [string, string]> = {
  image: ['picture', 'pictures'],
  video: ['clip', 'clips'],
  audio: ['sound', 'sounds'],
};

/**
 * WHAT IS WRONG WITH THIS SHOT, said the way the card says it: short, plain,
 * and with the one action that fixes it.
 *
 * `checkShot` stays as it is for the agent, which wants the full reasoning. The
 * card needs a sentence a person reads in a glance, and only problems that
 * apply to what will actually be SENT (`sentMedia`), so a reference parked for
 * the other mode is not reported as a problem.
 */
export function cardNotes(
  shot: {
    model: string;
    durationSec: number;
    aspect?: string;
    inputMode?: string;
    media: ReadonlyArray<{ id: string; kind: string; role: string }>;
  },
  caps: ModelCaps | null,
  firstFrameRatio: number | null = null,
): CardNote[] {
  if (!caps) return [];
  const out: CardNote[] = [];
  const name = caps.label;

  if (caps.local && !caps.local.ready) {
    out.push({ text: `${name} is not ready on ${caps.local.nodeName}. ${caps.local.missing || 'It needs setting up first.'}` });
  }

  const sent = sentMedia(shot, caps);

  // The first frame's shape against the shot's.
  const first = sent.find(m => m.role === 'firstFrame' && m.kind === 'image');
  const options = caps.aspectRatios ?? [];
  const shotAspect = aspectFor({ aspect: shot.aspect, model: shot.model }, caps);
  const shotRatio = ratioOf(shotAspect);
  if (first && firstFrameRatio && shotRatio
      && Math.abs(Math.log(firstFrameRatio) - Math.log(shotRatio)) > 0.12) {
    const near = closestAspect(firstFrameRatio, options);
    const nearLabel = near && Math.abs(Math.log(ratioOf(near)!) - Math.log(firstFrameRatio)) < 0.12
      ? ` (${near})` : '';
    out.push({
      text: `The first frame is ${shapeWord(firstFrameRatio)}${nearLabel} but this shot is ${shotAspect}.`,
      ...(near && near !== shotAspect
        ? { fix: { kind: 'aspect' as const, value: near, label: 'Use the picture’s shape' } }
        : {}),
    });
  }

  if (caps.lengthIsTarget) {
    out.push({ text: `${name} treats the length as a target; the clip may come back shorter or longer. You pay for what it makes.` });
  }

  const last = sent.find(m => m.role === 'lastFrame');
  if (last && !caps.supportsLastFrame) {
    out.push({
      text: `${name} can't use a last frame, so this one won't be sent.`,
      fix: { kind: 'remove', mediaId: last.id, label: 'Remove it' },
    });
  }

  for (const kind of ['image', 'video', 'audio'] as const) {
    const max = refLimit(caps, kind);
    if (max === undefined) continue;
    const of = sent.filter(m => m.kind === kind);
    if (of.length <= max) continue;
    const [one, many] = KIND_NOUN[kind];
    const extra = of[of.length - 1]!;
    out.push(max === 0
      ? {
          text: `${name} can't use ${many}, so ${of.length === 1 ? 'this one' : `these ${of.length}`} won't be sent.`,
          fix: { kind: 'remove', mediaId: extra.id, label: of.length === 1 ? 'Remove it' : 'Remove one' },
        }
      : {
          text: `${name} takes ${max} ${max === 1 ? one : many} and this shot has ${of.length}. The last ${
            of.length - max === 1 ? 'one' : of.length - max} won't be sent.`,
          fix: { kind: 'remove', mediaId: extra.id, label: 'Remove the last one' },
        });
  }

  if (shot.durationSec > 0 && shot.durationSec > caps.maxDurationSec) {
    out.push({
      text: `${name} makes clips up to ${caps.maxDurationSec} s.`,
      fix: { kind: 'duration', value: snapDuration(caps, caps.maxDurationSec), label: `Use ${snapDuration(caps, caps.maxDurationSec)} s` },
    });
  }

  return out;
}

/**
 * Why a dropped item cannot be used by this model, in one line — or '' when it
 * can. Shown as a toast the moment something lands on a card, so nobody finds
 * out from a finished clip.
 */
export function dropRefusal(
  shot: { inputMode?: string; media: ReadonlyArray<{ id: string; kind: string; role: string }> },
  item: { id: string; kind: string; role: string },
  caps: ModelCaps | null,
): string {
  if (!caps || isEditOnlyAudio(item)) return '';
  const kind = item.kind as RefKindOfMedia;
  const mode = resolveInputMode(shot, caps);
  if (mode === 'frames' && !isFrameRole(item.role) && item.role !== 'narration' && item.role !== 'dialogue') {
    return `Saved as a reference. ${caps.label} uses frames or references, not both: switch to References to use it.`;
  }
  if (mode === 'refs' && isFrameRole(item.role)) {
    return `Saved as a frame. ${caps.label} uses frames or references, not both: switch to Frames to use it.`;
  }
  if (!isFrameRole(item.role)) {
    const max = refLimit(caps, kind);
    const [, many] = KIND_NOUN[kind] ?? ['item', 'items'];
    if (max === 0) return `${caps.label} can't use ${many} as references, so this won't be sent.`;
    if (max !== undefined) {
      const sentOfKind = sentMedia(shot, caps).filter(m => m.kind === kind);
      const at = sentOfKind.findIndex(m => m.id === item.id);
      if (at >= max) return `${caps.label} takes up to ${max} ${many}, so this one won't be sent.`;
    }
  }
  if (item.role === 'lastFrame' && !caps.supportsLastFrame) return `${caps.label} can't use a last frame.`;
  return '';
}

/**
 * WHAT A TAKE ASKED FOR AGAINST WHAT IT MADE, when they differ by half a second
 * or more: "Asked for 25 s, Meta Muse Video 2 made 23 s." '' otherwise.
 */
export function takeLengthNote(take: { askedSec?: number; durationSec: number; model?: string; status?: string }): string {
  const asked = Number(take.askedSec);
  const made = Number(take.durationSec);
  if (take.status && take.status !== 'ready') return '';
  if (!(asked > 0) || !(made > 0) || Math.abs(asked - made) < 0.5) return '';
  const sec = (n: number) => `${Math.round(n * 10) / 10} s`;
  const who = (take.model && effectiveModel(take.model)?.label) || 'The model';
  return `Asked for ${sec(asked)}, ${who} made ${sec(made)}.`;
}
