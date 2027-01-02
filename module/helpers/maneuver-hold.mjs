import { SYSTEM } from "../config/system.mjs"
import { COAttackRoll } from "../documents/roll.mjs"
import { resolveCriticalThreshold } from "./critical-threshold.mjs"
import { cleanFormulaSigns } from "./formula-signs.mjs"
import ManeuverHandler from "./maneuver-handler.mjs"
import { countTrailing, getBestAbility } from "./maneuvers.mjs"
import OpposedRollHandler from "./opposed-roll.mjs"
import Utils from "./utils.mjs"

/**
 * Prise tenue par l'attaquant (Saisir, Étrangler) : tests de la cible pour résister ou se dégager, et perte de connaissance.
 *
 * Chaque test a sa carte, dont les options du jet donnent l'étape (`step`), la carte de la manœuvre (`origin`), l'acteur tenu (`held`) et l'effet (`slug`).
 * Le nombre d'échecs se lit sur ces cartes : il n'est enregistré nulle part.
 */
export default class ManeuverHold {
  /** Résultat d'une carte, `null` tant que le test opposé n'est pas résolu. */
  static #getResult(message) {
    const [result] = message.system.targetResults ?? []
    if (!result) return message.system.result
    return result.needsOppositeRoll ? null : result
  }

  /** Carte précédente de la même manœuvre, si la cible est encore tenue : sert à compter les réussites consécutives. */
  static getPrevious(actor, maneuver, target) {
    if (!maneuver.faint?.consecutive) return null
    const slug = ManeuverHandler.getEffectSlug(actor, maneuver, maneuver.effect)
    if (!target.actor.system.currentEffects.some((effect) => effect.slug === slug)) return null
    const previous = game.messages.contents.findLast((message) => {
      const options = message.rolls[0]?.options
      return options?.maneuver === maneuver.id && !options.step && message.system.targetResults?.[0]?.uuid === target.uuid && message.getAssociatedActor()?.uuid === actor.uuid
    })
    return previous?.id ?? null
  }

  /**
   * Ajoute à la carte de la manœuvre le test de la cible.
   * @param {ChatMessage} message
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {COActor} held Acteur tenu.
   * @param {Function} addButton
   */
  static addFollowUps(message, maneuver, held, addButton) {
    if (!(maneuver.escape || maneuver.resist) || !held.isOwner) return
    const slug = message.system.customEffect?.slug
    if (!held.system.currentEffects.some((effect) => effect.slug === slug)) return
    if (maneuver.resist) {
      const label = game.i18n.format("CO.maneuver.resist", { ability: game.i18n.localize(`CO.abilities.long.${maneuver.resist.ability}`) })
      addButton("fa-solid fa-lungs", label, () => ManeuverHold.#resist(message, maneuver, held))
    } else addButton("fa-solid fa-person-running", game.i18n.localize("CO.maneuver.escape"), () => ManeuverHold.#escape(message, maneuver, held))
  }

  /**
   * Suites de la carte d'un test de la cible : se libérer, ou perdre connaissance après trop d'échecs.
   * @param {ChatMessage} message
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {Function} addButton
   * @param {Function} addLine
   */
  static addStepFollowUps(message, maneuver, addButton, addLine) {
    const { step, origin: originId, held: heldUuid, slug } = message.rolls[0].options
    const held = fromUuidSync(heldUuid)
    const origin = game.messages.get(originId)
    const result = ManeuverHold.#getResult(message)
    if (!held || !origin || !result) return
    const holder = origin.getAssociatedActor()
    const has = (id) => held.system.currentEffects.some((effect) => effect.slug === id)
    const isHolder = game.user.isGM || Boolean(holder?.isOwner)

    if (result.isSuccess) {
      if (!has(slug) || !held.isOwner) return
      if (step === "resist") addButton("fa-solid fa-person-running", game.i18n.localize("CO.maneuver.escape"), () => ManeuverHold.#breakFree(origin, maneuver, held))
      else addButton("fa-solid fa-link-slash", game.i18n.localize("CO.maneuver.free"), () => ManeuverHandler.endEffect(held, slug))
      return
    }

    const { faint } = maneuver
    if (!result.isFailure || faint?.step !== step) return
    const count = ManeuverHold.#countFailures(message, origin, faint)
    addLine(game.i18n.format("CO.maneuver.failures", { count, max: faint.failures }))
    if (count < faint.failures || !isHolder) return
    const faintSlug = ManeuverHandler.getEffectSlug(holder, ManeuverHold.#getFaintManeuver(maneuver), faint)
    if (has(slug)) addButton("fa-solid fa-face-dizzy", game.i18n.localize(faint.label), () => ManeuverHold.#faint(holder, maneuver, held, slug))
    else if (faint.lasting && has(faintSlug)) addButton("fa-solid fa-link-slash", game.i18n.localize(faint.endLabel), () => ManeuverHandler.endEffect(held, faintSlug))
  }

  /**
   * Échecs à la suite, celui de cette carte compris. Selon le livre, ce sont ceux d'une même prise, ou ceux de manœuvres réussies consécutives.
   */
  static #countFailures(message, origin, faint) {
    const getSteps = ({ id }) => game.messages.filter(({ rolls }) => rolls[0]?.options.origin === id && rolls[0].options.step === faint.step)
    const isFailure = (card) => Boolean(card && ManeuverHold.#getResult(card)?.isFailure)
    if (!faint.consecutive) {
      const steps = getSteps(origin)
      return countTrailing(steps.slice(0, steps.indexOf(message) + 1).map(isFailure))
    }
    const outcomes = [isFailure(message)]
    let previous = game.messages.get(origin.rolls[0].options.previous)
    while (previous) {
      outcomes.unshift(Boolean(ManeuverHold.#getResult(previous)?.isSuccess) && isFailure(getSteps(previous).at(-1)))
      previous = game.messages.get(previous.rolls[0].options.previous)
    }
    return countTrailing(outcomes)
  }

  /** Test opposé pour se dégager. Chacun utilise sa meilleure caractéristique parmi celles que le livre permet. */
  static async #escape(message, maneuver, held) {
    const holder = message.getAssociatedActor()
    if (!holder) return
    const ability = getBestAbility(held.getRollData(), maneuver.escape.abilities)
    const against = getBestAbility(holder.getRollData(), maneuver.escape.against)
    await ManeuverHold.#rollAbility(message, maneuver, held, ability, game.i18n.localize("CO.maneuver.escape"), {
      step: "escape",
      target: ManeuverHold.#getHolderTarget(holder),
      oppositeValue: `@oppose.${against}`,
    })
  }

  /** Test de caractéristique pour résister, contre une difficulté qui dépend de l'attaquant. */
  static async #resist(message, maneuver, held) {
    const holder = message.getAssociatedActor()
    if (!holder) return
    const { ability, difficulty, against } = maneuver.resist
    const abilities = holder.getRollData()
    const label = game.i18n.format("CO.maneuver.resist", { ability: game.i18n.localize(`CO.abilities.long.${ability}`) })
    await ManeuverHold.#rollAbility(message, maneuver, held, ability, label, { step: "resist", difficulty: String(difficulty + abilities[getBestAbility(abilities, against)]) })
  }

  static async #rollAbility(message, maneuver, held, ability, label, { step, ...rest }) {
    const test = await held.rollSkill(ability, { chatFlavor: `${game.i18n.localize(maneuver.label)} - ${label}`, showResult: false, showOppositeRoll: false })
    if (!test) return
    await ManeuverHandler.createMessage({
      actor: held,
      maneuver,
      roll: COAttackRoll.fromTerms(test.roll.terms),
      dice: test.roll.options.dice ?? "standard",
      actionName: label,
      actionType: "",
      rollMode: test.roll.options.rollMode,
      tooltip: Utils.getTooltip(game.i18n.localize(`CO.abilities.long.${ability}`), held.system.abilities[ability].value),
      rollOptions: { critical: Number(test.roll.options.critical) || SYSTEM.BASE_CRITICAL, ...ManeuverHold.#getStepOptions(message, held, step) },
      ...rest,
    })
  }

  /** Attaque au contact contre la DEF de celui qui tient la prise. */
  static async #breakFree(origin, maneuver, held) {
    const holder = origin.getAssociatedActor()
    if (!holder) return
    const actionType = SYSTEM.ACTION_TYPES.melee.id
    const { attack } = ManeuverHandler.getAttack(held, actionType)
    const { dice, formula } = held.getAttackDice(actionType)
    const roll = await new COAttackRoll(cleanFormulaSigns(`${formula} + ${attack}`), held.getRollData()).evaluate()
    const critical = resolveCriticalThreshold(undefined, held.system.combat.crit.value)
    const target = ManeuverHold.#getHolderTarget(holder)
    await ManeuverHandler.createMessage({
      actor: held,
      maneuver,
      target,
      roll,
      dice,
      targetResult: ManeuverHandler.resolveAgainstDefense(roll, target, critical, actionType),
      actionName: game.i18n.localize("CO.maneuver.escape"),
      actionType,
      tooltip: Utils.getTooltip(game.i18n.localize("CO.combat.long.melee"), attack),
      rollOptions: { critical, ...ManeuverHold.#getStepOptions(origin, held, "breakFree") },
    })
  }

  static #getStepOptions(origin, held, step) {
    return { step, origin: origin.id, held: held.uuid, slug: origin.system.customEffect?.slug }
  }

  static #getHolderTarget(holder) {
    return { actor: holder, uuid: holder.uuid, name: holder.name, img: holder.img }
  }

  static #getFaintManeuver(maneuver) {
    return { id: `${maneuver.id}.faint`, label: maneuver.faint.label }
  }

  /** La perte de connaissance remplace l'effet de la prise. */
  static async #faint(holder, maneuver, held, slug) {
    const { customEffect, additionalEffect } = await ManeuverHandler.prepareEffectData(holder, ManeuverHold.#getFaintManeuver(maneuver), maneuver.faint)
    if (!game.user.isGM && !game.users.activeGM) return ui.notifications.warn(game.i18n.localize("CO.notif.warningNoActiveGM"))
    await ManeuverHandler.endEffect(held, slug)
    await OpposedRollHandler.applyEffects({ customEffect, additionalEffect, result: { isSuccess: true }, targetActor: held })
  }
}
