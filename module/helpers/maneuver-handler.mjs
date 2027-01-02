import { SYSTEM } from "../config/system.mjs"
import { COAttackRoll, CORoll } from "../documents/roll.mjs"
import CustomEffectData from "../models/schemas/custom-effect.mjs"
import { resolveCriticalThreshold } from "./critical-threshold.mjs"
import { cleanFormulaSigns } from "./formula-signs.mjs"
import ManeuverHold from "./maneuver-hold.mjs"
import {
  NO_CRITICAL,
  REPETITION_STEP,
  computeManeuverModifiers,
  getAttackTypes,
  getKnockoutTest,
  getPushDistance,
  getSizeModifier,
  getThrowDistance,
  hasPersistentEffect,
  isAgainstDefense,
  resolveManeuverEffect,
} from "./maneuvers.mjs"
import Utils from "./utils.mjs"
import { getWeaponChoices } from "./weapon-damage.mjs"
import WeaponManeuver from "./weapon-maneuver.mjs"

/** Clé du compteur de tentatives des tests faits pour ne pas être assommé */
const KNOCKOUT_KEY = "knockout"

/** Durée de l'assommement : 1d6 minutes (p. 218) */
const KNOCKOUT_DURATION = "1d6"

/**
 * @typedef {object} ManeuverTarget
 * @property {COActor} actor
 * @property {string} uuid UUID de l'acteur.
 * @property {string} name
 * @property {string|null} img
 * @property {string|null} tokenId
 *
 * @typedef {object} ManeuverOptions
 * @property {"unarmed"|"melee"|"ranged"|"magical"} [attackType="melee"] Attaque utilisée par l'attaquant. Si la manœuvre ne la permet pas, la première qu'elle permet.
 * @property {string} [weapon] Arme choisie, pour une manœuvre faite avec une arme (cf. WeaponManeuver.getWeapons). La première par défaut.
 * @property {boolean} [finesse=false] L'AGI remplace la FOR, au contact seulement.
 * @property {boolean} [quadruped=false] La cible est un quadrupède.
 * @property {boolean} [cornered=false] La cible est acculée.
 * @property {boolean} [bludgeoning] L'arme inflige des DM contondants. Par défaut, d'après les armes équipées.
 * @property {string} [choice] Effet choisi, pour une manœuvre qui en propose plusieurs.
 * @property {number} [attempts] Tentatives déjà faites contre la cible. Par défaut, celles comptées dans le combat.
 * @property {number} [freeModifier=0] Modificateur libre.
 * @property {string} [rollMode] Visibilité du jet, celle du tchat par défaut.
 */

/** Manœuvres de combat (COF2 p. 217-218, COC2 p. 90-92) : préparation du test, carte de tchat, effets et compteur de tentatives. */
export default class ManeuverHandler {
  /**
   * Manœuvre déclarée par un module de contenu.
   * @param {string} id
   * @returns {import("./maneuvers.mjs").Maneuver|undefined}
   */
  static get(id) {
    return game.system.CONST.maneuvers.find((maneuver) => maneuver.id === id)
  }

  /**
   * Cible de la manœuvre : le seul token ciblé par l'utilisateur, autre que l'attaquant.
   * @param {COActor} actor L'attaquant.
   * @returns {ManeuverTarget|null}
   */
  static getTarget(actor) {
    const tokens = [...game.user.targets].filter((token) => token.actor)
    if (tokens.length !== 1 || tokens[0].actor.uuid === actor.uuid) return null
    const [token] = tokens
    return { actor: token.actor, uuid: token.actor.uuid, name: token.name, img: token.document.texture?.src ?? token.actor.img ?? null, tokenId: token.document.id }
  }

  // #region Compteur de tentatives

  /**
   * Combattant qui représente un acteur dans le combat en cours.
   * @param {COActor} actor
   * @param {string|null} [tokenId] Token visé, prioritaire quand l'acteur en a plusieurs.
   * @returns {Combatant|null} `null` hors combat.
   */
  static getCombatant(actor, tokenId = null) {
    const combat = game.combat
    if (!combat?.started || !actor) return null
    return (tokenId && combat.getCombatantsByToken(tokenId)[0]) || combat.getCombatantsByActor(actor)[0] || null
  }

  /**
   * Tentatives déjà faites contre un combattant, tous attaquants confondus.
   * @param {Combatant|null} combatant
   * @param {string} key Identifiant de la manœuvre.
   * @returns {number}
   */
  static getAttempts(combatant, key) {
    return combatant?.getFlag("co2", "diminishing")?.maneuver?.[key] ?? 0
  }

  /**
   * Compte une tentative. Seul le MJ peut modifier le combattant : un joueur passe par lui, et rien n'est compté sans MJ connecté.
   * @param {Combatant|null} combatant
   * @param {string} key
   */
  static async recordAttempt(combatant, key) {
    if (!combatant) return
    const data = { combatantUuid: combatant.uuid, key }
    if (game.user.isGM) return ManeuverHandler._handleQueryRecordAttempt(data)
    await game.users.activeGM?.query("co2.recordManeuverAttempt", data)
  }

  /**
   * @param {object} data
   * @param {string} data.combatantUuid
   * @param {string} data.key
   */
  static async _handleQueryRecordAttempt({ combatantUuid, key } = {}) {
    const combatant = fromUuidSync(combatantUuid)
    if (!combatant) return
    await combatant.update({ [`flags.co2.diminishing.maneuver.${key}`]: ManeuverHandler.getAttempts(combatant, key) + 1 })
  }

  /**
   * Remet à zéro le compteur d'une manœuvre, pour le MJ.
   * @param {Combatant|null} combatant
   * @param {string} key
   */
  static async resetAttempts(combatant, key) {
    if (!combatant || !game.user.isGM) return
    await combatant.update({ [`flags.co2.diminishing.maneuver.${key}`]: 0 })
  }

  // #endregion

  // #region Test

  /**
   * L'attaquant a-t-il, par défaut, une arme contondante ? Une rencontre n'a pas d'arme équipée : c'est au MJ de l'indiquer.
   * @param {COActor} actor
   * @returns {boolean}
   */
  static hasBludgeoningWeapon(actor) {
    return actor.type === "character" && getWeaponChoices(actor, SYSTEM.ACTION_TYPES.melee.id).some(({ damageType }) => damageType === "bludgeoning")
  }

  /**
   * Clé de traduction d'un modificateur : une caractéristique porte son nom (Distraire : Charisme).
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {import("./maneuvers.mjs").ManeuverModifier["id"]} id
   * @returns {string}
   */
  static getModifierLabel(maneuver, id) {
    return id === "ability" ? SYSTEM.ABILITIES[maneuver.ability].label : `CO.maneuver.modifiers.${id}`
  }

  /**
   * Bonus d'attaque d'un acteur pour un type d'attaque.
   * @param {COActor} actor
   * @param {"unarmed"|"melee"|"ranged"|"magical"} attackType
   * @returns {{ combatKey: string, attack: number }} Clé de `system.combat` et bonus total.
   */
  static getAttack(actor, attackType) {
    if (attackType === "unarmed") attackType = SYSTEM.ACTION_TYPES.melee.id
    const combatKey = attackType === SYSTEM.ACTION_TYPES.magical.id ? "magic" : attackType
    return { combatKey, attack: actor.getAttackScore(attackType) }
  }

  /**
   * Bonus des capacités qui réduisent le malus d'une manœuvre : modificateurs de combat d'une cible déclarée par le module de contenu.
   * @param {COActor} actor
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {string} attackType
   * @returns {number}
   */
  static getCapacityBonus(actor, maneuver, attackType) {
    const target = maneuver.modifierTarget ?? `maneuver${attackType.capitalize()}`
    return actor.system.computeTotalModifiersByTarget(actor.system.combatModifiers, target).total
  }

  /**
   * Calcule tout ce qui dépend des options, sans rien lancer : la fenêtre et le test donnent ainsi les mêmes valeurs.
   *
   * @param {COActor} actor L'attaquant.
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {ManeuverTarget|null} target
   * @param {ManeuverOptions} [options={}]
   */
  static prepare(
    actor,
    maneuver,
    target,
    { attackType = SYSTEM.ACTION_TYPES.melee.id, finesse = false, quadruped = false, cornered = false, bludgeoning, choice, attempts, weapon: weaponId, freeModifier = 0 } = {},
  ) {
    const abilities = actor.getRollData()
    const attackTypes = getAttackTypes(maneuver)
    if (!attackTypes.includes(attackType)) attackType = attackTypes[0]
    const weapons = maneuver.weapon ? WeaponManeuver.getWeapons(actor, maneuver) : []
    const weapon = weapons.find(({ id }) => id === weaponId) ?? weapons[0] ?? null
    if (weapon) attackType = weapon.type
    const { combatKey, attack } = ManeuverHandler.getAttack(actor, attackType)
    const actionType = attackType === "unarmed" ? SYSTEM.ACTION_TYPES.melee.id : attackType

    const againstDefense = isAgainstDefense(maneuver)
    const combatant = target ? ManeuverHandler.getCombatant(target.actor, target.tokenId) : null
    // Le rendement décroissant est une règle des tests opposés
    attempts = againstDefense ? 0 : (attempts ?? ManeuverHandler.getAttempts(combatant, maneuver.id))

    const { modifiers, total } = computeManeuverModifiers(maneuver, {
      abilities,
      attackerSize: actor.system.details.size,
      targetSize: target?.actor.system.details?.size,
      sizeOrder: Object.keys(SYSTEM.SIZES),
      attempts,
      quadruped,
      finesse: finesse && !againstDefense && attackType === SYSTEM.ACTION_TYPES.melee.id,
      meleeAbility: actor.system.combat.melee.ability || undefined,
      capacity: ManeuverHandler.getCapacityBonus(actor, maneuver, attackType),
      freeModifier,
    })

    const weaker = Boolean(target) && target.actor.system.currentLevel < actor.system.currentLevel
    bludgeoning ??= ManeuverHandler.hasBludgeoningWeapon(actor)
    const knockout = getKnockoutTest(maneuver, { weaker, bludgeoning })
    const effect = resolveManeuverEffect(maneuver, { choice, cornered, abilities })
    return {
      attackType,
      actionType,
      weapons,
      weapon,
      combatKey,
      combatant,
      attack: weapon?.score ?? attack,
      attempts,
      modifiers,
      total,
      ...actor.getAttackDice(actionType, { maneuver: true }),
      effect,
      distance: getPushDistance(maneuver, abilities),
      throwDistance: getThrowDistance(effect, abilities),
      canHold: Boolean(maneuver.hold) && weaker,
      // État initial des cases de la carte, en plus du test
      knockout: knockout && { ...knockout, surprised: target.actor.statuses.has("surprised"), bludgeoning },
    }
  }

  /**
   * Lance une manœuvre contre la cible de l'utilisateur. Une tentative de test opposé est comptée.
   *
   * @param {COActor} actor L'attaquant.
   * @param {string} maneuverId
   * @param {ManeuverOptions} [options={}]
   * @returns {Promise<ChatMessage|boolean|null>} La carte du test, `true` pour l'attaque d'une arme, ou une valeur vide si rien n'a été lancé.
   */
  static async roll(actor, maneuverId, options = {}) {
    const maneuver = ManeuverHandler.get(maneuverId)
    if (!maneuver) return null
    if (maneuver.weapon) return WeaponManeuver.start(actor, maneuver, options)
    const label = game.i18n.localize(maneuver.label)
    const target = ManeuverHandler.getTarget(actor)
    if (!target) {
      ui.notifications.warn(game.i18n.format("CO.notif.warningManeuverTarget", { name: label }))
      return null
    }

    const prepared = ManeuverHandler.prepare(actor, maneuver, target, options)
    const { actionType, combatKey, combatant, attack, modifiers, total, dice, formula, distance, throwDistance, canHold, knockout } = prepared
    const roll = new COAttackRoll(cleanFormulaSigns(`${formula} + ${attack}${total ? ` + ${total}` : ""}`), actor.getRollData())
    await roll.evaluate()

    // Contre la DEF, le résultat est connu tout de suite, et une réussite critique change l'effet
    const againstDefense = isAgainstDefense(maneuver)
    const critical = againstDefense ? resolveCriticalThreshold(undefined, actor.system.combat.crit.value) : NO_CRITICAL
    const targetResult = againstDefense ? ManeuverHandler.resolveAgainstDefense(roll, target, critical, actionType) : null
    const effect = targetResult?.isCritical ? resolveManeuverEffect(maneuver, { choice: options.choice, abilities: actor.getRollData(), isCritical: true }) : prepared.effect

    const subtitle = [game.i18n.localize("CO.maneuver.label")]
    if (distance) subtitle.push(game.i18n.format("CO.maneuver.pushDistance", { distance }))
    if (throwDistance) subtitle.push(game.i18n.format("CO.maneuver.throwDistance", { distance: throwDistance }))
    if (effect?.label) subtitle.push(game.i18n.localize(effect.label))

    const message = await ManeuverHandler.createMessage({
      actor,
      maneuver,
      target,
      roll,
      dice,
      effect,
      oppositeValue: againstDefense ? null : "@oppose.atc",
      targetResult,
      actionName: subtitle.join(" - "),
      actionType,
      rollMode: options.rollMode,
      tooltip: [
        Utils.getTooltip(game.i18n.localize(`CO.combat.long.${combatKey}`), attack),
        ...modifiers.map(({ id, value }) => Utils.getTooltip(game.i18n.localize(ManeuverHandler.getModifierLabel(maneuver, id)), value > 0 ? `+${value}` : value)),
      ].join(""),
      // Pas de réussite critique pour une manœuvre résolue par un test opposé (COF2 p. 217)
      rollOptions: {
        critical,
        noCritical: !againstDefense,
        canHold,
        knockout,
        choice: effect?.id ?? null,
        note: effect?.note ?? null,
        previous: ManeuverHold.getPrevious(actor, maneuver, target),
      },
    })
    if (!againstDefense) await ManeuverHandler.recordAttempt(combatant, maneuver.id)
    return message
  }

  /**
   * Résultat d'une manœuvre contre la DEF de la cible, avec les mêmes règles qu'une attaque : une cible immobilisée peut subir un critique automatique.
   *
   * @param {COAttackRoll} roll Jet évalué.
   * @param {ManeuverTarget} target
   * @param {number} critical Seuil de réussite critique.
   * @param {string} actionType Attaque utilisée.
   * @returns {object} Entrée de `targetResults`.
   */
  static resolveAgainstDefense(roll, target, critical, actionType) {
    roll.options = { type: "attack", critical }
    const [result] = Utils.computeTargetResults([target], "@cible.def", roll.total, CORoll.analyseRollResult(roll), { actionType })
    return { ...result, img: target.img }
  }

  /**
   * Publie la carte d'un test. La cible y répond à un test opposé comme à tout autre ; contre la DEF, le résultat y est déjà.
   * Sans `oppositeValue` ni `targetResult`, c'est un test contre une `difficulty`, sans cible.
   */
  static async createMessage({ actor, maneuver, target, roll, dice, effect, oppositeValue, targetResult, difficulty, actionName, actionType, rollMode, tooltip, rollOptions }) {
    const label = game.i18n.localize(maneuver.label)
    const displayDifficulty = game.settings.get("co2", "displayDifficulty")
    // La carte attend une formule ; une cible touchée automatiquement n'a pas de difficulté
    difficulty = oppositeValue ?? targetResult?.difficulty?.toString() ?? difficulty ?? null
    const targetResults = []
    if (targetResult) targetResults.push(targetResult)
    else if (oppositeValue) {
      targetResults.push({
        uuid: target.uuid,
        name: target.name,
        img: target.img,
        difficulty: null,
        isSuccess: false,
        isFailure: false,
        isCritical: false,
        isFumble: false,
        needsOppositeRoll: true,
      })
    }
    roll.options = {
      actorId: actor.id,
      rollMode: rollMode ?? game.settings.get("core", "messageMode"),
      type: "attack",
      maneuver: maneuver.id,
      itemName: label,
      itemImg: maneuver.img ?? null,
      actionName,
      actionType,
      flavor: label,
      dice,
      bonus: 0,
      oppositeRoll: Boolean(oppositeValue),
      oppositeTarget: target?.uuid ?? null,
      oppositeValue,
      hasLuckyPoints: actor.hasLuckyPoints,
      useDifficulty: true,
      showDifficulty: displayDifficulty === "all" || (displayDifficulty === "gm" && game.user.isGM),
      difficulty,
      tooltip: await roll.getTooltip(),
      tactical: "none",
      formulaAttackTooltip: tooltip,
      targetResults,
      maneuverEffect: hasPersistentEffect(effect),
      ...rollOptions,
    }

    const system = {
      subtype: "attack",
      targets: target ? [target.uuid] : [],
      targetResults,
      result: CORoll.analyseRollResult(roll),
      linkedRoll: null,
      oppositeValue,
    }
    if (hasPersistentEffect(effect)) Object.assign(system, await ManeuverHandler.prepareEffectData(actor, maneuver, effect))

    return roll.toMessage(
      { speaker: ChatMessage.getSpeaker({ actor, scene: canvas.scene }), style: CONST.CHAT_MESSAGE_STYLES.OTHER, type: "action", system },
      { messageMode: roll.options.rollMode },
    )
  }

  /**
   * Effet d'une manœuvre et condition de sa pose, au format d'une carte de tchat.
   * @returns {Promise<{ customEffect: object, additionalEffect: object }>}
   */
  static async prepareEffectData(actor, maneuver, effect) {
    const customEffect = await ManeuverHandler.createEffect(actor, maneuver, effect)
    return {
      customEffect: customEffect.toObject(),
      additionalEffect: { active: true, applyOn: SYSTEM.RESOLVER_RESULT.success.id, duration: customEffect.duration, unit: customEffect.unit },
    }
  }

  /**
   * Identifiant de l'effet qu'un attaquant pose avec une manœuvre.
   * @param {COActor} actor
   * @param {{ id: string }} maneuver
   * @param {{ id?: string }} effect
   * @returns {string}
   */
  static getEffectSlug(actor, maneuver, effect) {
    return [actor.id, "maneuver", maneuver.id, effect.id].filter(Boolean).join(".").slugify()
  }

  /**
   * Effet temporaire posé sur la cible : un round par défaut, ou sans limite pour un effet auquel il faut mettre fin.
   *
   * @param {COActor} actor L'attaquant.
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {import("./maneuvers.mjs").ManeuverEffect} effect
   * @returns {Promise<CustomEffectData>}
   */
  static async createEffect(actor, maneuver, effect) {
    return new CustomEffectData({
      name: game.i18n.localize(maneuver.effectLabel ?? maneuver.label),
      source: actor.uuid,
      statuses: effect.statuses ?? [],
      startedAt: game.combat?.round ?? 0,
      ...(effect.lasting ? { unit: SYSTEM.COMBAT_UNITE.unlimited.id, duration: "1", remainingTurn: 1 } : await ManeuverHandler.#rollDuration(effect.duration, effect.unit)),
      modifiers: (effect.modifiers ?? []).map(({ subtype, target, value }) => ({
        source: actor.uuid,
        type: SYSTEM.MODIFIERS_TYPE.capacity.id,
        subtype,
        target,
        apply: SYSTEM.MODIFIERS_APPLY.others.id,
        value: String(value),
      })),
      formula: "",
      slug: ManeuverHandler.getEffectSlug(actor, maneuver, effect),
    })
  }

  /**
   * Tire la durée d'un effet. Les minutes sont comptées en secondes, que le système convertit en rounds.
   *
   * @param {string|number} [formula="1"]
   * @param {"round"|"minute"} [unit="round"]
   * @returns {Promise<{ unit: string, duration: string, remainingTurn: number }>}
   */
  static async #rollDuration(formula = "1", unit = "round") {
    const { total } = await new Roll(String(formula)).evaluate()
    if (unit !== "minute") return { unit: SYSTEM.COMBAT_UNITE.round.id, duration: String(total), remainingTurn: total }
    const seconds = total * 60
    return { unit: SYSTEM.COMBAT_UNITE.second.id, duration: String(seconds), remainingTurn: Math.round(seconds / CONFIG.time.roundTime) }
  }

  // #endregion

  // #region Suites d'une manœuvre réussie

  /**
   * Maintient la prise par un test opposé, modifié par la différence de taille mais pas par le malus de la manœuvre.
   * Ce n'est pas une nouvelle tentative : rien n'est compté.
   *
   * @param {ChatMessage} message Carte de la manœuvre réussie, ou d'un maintien réussi.
   * @returns {Promise<ChatMessage|null>}
   */
  static async hold(message) {
    const maneuver = ManeuverHandler.get(message.rolls[0]?.options.maneuver)
    const actor = message.getAssociatedActor()
    const [result] = message.system.targetResults
    const targetActor = result && fromUuidSync(result.uuid)
    if (!maneuver?.hold || !actor || !targetActor) return null

    const { ability } = maneuver.hold
    const size = maneuver.size ? getSizeModifier(actor.system.details.size, targetActor.system.details?.size, Object.keys(SYSTEM.SIZES)) : 0
    const label = game.i18n.localize("CO.maneuver.hold")
    const test = await actor.rollSkill(ability, {
      chatFlavor: `${game.i18n.localize(maneuver.label)} - ${label}`,
      bonus: Math.max(0, size),
      malus: Math.max(0, -size),
      showResult: false,
      showOppositeRoll: false,
    })
    if (!test) return null

    return ManeuverHandler.createMessage({
      actor,
      maneuver,
      target: { actor: targetActor, uuid: result.uuid, name: result.name, img: result.img },
      roll: COAttackRoll.fromTerms(test.roll.terms),
      dice: test.roll.options.dice ?? "standard",
      effect: maneuver.effect,
      oppositeValue: `@oppose.${ability}`,
      actionName: label,
      actionType: "",
      rollMode: test.roll.options.rollMode,
      tooltip: [
        Utils.getTooltip(game.i18n.localize(`CO.abilities.long.${ability}`), actor.system.abilities[ability].value),
        size ? Utils.getTooltip(game.i18n.localize("CO.maneuver.modifiers.size"), size > 0 ? `+${size}` : size) : "",
      ].join(""),
      rollOptions: { critical: Number(test.roll.options.critical) || SYSTEM.BASE_CRITICAL, canHold: true },
    })
  }

  /**
   * Cases de la carte d'une manœuvre qui peut assommer : celles corrigées par le MJ, sinon les valeurs du jet (état Surpris, case cochée dans la fenêtre des manœuvres).
   *
   * @param {ChatMessage} message
   * @returns {{ surprised: boolean, bludgeoning: boolean }|null} `null` si la cible ne risque pas d'être assommée.
   */
  static getKnockoutChoices(message) {
    const { knockout, maneuver } = message.rolls[0]?.options ?? {}
    if (!knockout) return null
    // Sans la case, la difficulté du jet indique si l'arme était contondante
    const bludgeoning = knockout.bludgeoning ?? knockout.difficulty === ManeuverHandler.get(maneuver)?.knockout?.bludgeoningDifficulty
    return { surprised: Boolean(knockout.surprised), bludgeoning, ...message.getFlag("co2", "knockout") }
  }

  /**
   * Demande à la cible le test qui lui évite d'être assommée, si la case « Cible surprise » est cochée sur la carte.
   * Le rendement décroissant lui donne +5 par test déjà demandé : la difficulté baisse d'autant.
   *
   * @param {ChatMessage} message Carte de la manœuvre réussie, dont l'effet vient d'être posé.
   */
  static async askKnockoutTest(message) {
    const choices = ManeuverHandler.getKnockoutChoices(message)
    if (!choices?.surprised) return
    const maneuver = ManeuverHandler.get(message.rolls[0].options.maneuver)
    const actor = message.getAssociatedActor()
    const [result] = message.system.targetResults
    const targetActor = result?.isSuccess && fromUuidSync(result.uuid)
    const knockout = maneuver && getKnockoutTest(maneuver, { weaker: true, bludgeoning: choices.bludgeoning })
    if (!knockout || !actor || !targetActor) return

    const combatant = ManeuverHandler.getCombatant(targetActor)
    const attempts = ManeuverHandler.getAttempts(combatant, KNOCKOUT_KEY)
    const bonus = attempts * REPETITION_STEP
    const customEffect = new CustomEffectData({
      name: game.i18n.localize("CO.maneuver.knockout"),
      source: actor.uuid,
      statuses: ["unconscious"],
      startedAt: game.combat?.round ?? 0,
      ...(await ManeuverHandler.#rollDuration(KNOCKOUT_DURATION, "minute")),
      formula: "",
      slug: [actor.id, "maneuver", KNOCKOUT_KEY].join(".").slugify(),
    })

    await actor.rollAskSave(null, {
      actionName: `${game.i18n.localize(maneuver.label)} - ${game.i18n.localize("CO.maneuver.knockout")}`,
      ability: knockout.ability,
      difficulty: String(knockout.difficulty - bonus),
      difficultyFormula: bonus ? `${knockout.difficulty} - ${bonus}` : null,
      showDifficulty: true,
      targetType: SYSTEM.RESOLVER_TARGET.single.id,
      targets: [{ actor: targetActor, name: result.name }],
      customEffect: customEffect.toObject(),
      additionalEffect: { active: true, applyOn: SYSTEM.RESOLVER_RESULT.failure.id, duration: customEffect.duration, unit: customEffect.unit },
    })
    await ManeuverHandler.recordAttempt(combatant, KNOCKOUT_KEY)
  }

  /**
   * Met fin à l'effet d'une manœuvre. L'attaquant n'a pas les droits sur la cible : il passe par le MJ.
   * @param {COActor} targetActor
   * @param {string} slug
   */
  static async endEffect(targetActor, slug) {
    const data = { targetUuid: targetActor.uuid, slug }
    if (targetActor.isOwner) return ManeuverHandler._handleQueryEndEffect(data)
    if (!game.users.activeGM) return ui.notifications.warn(game.i18n.localize("CO.notif.warningNoActiveGM"))
    await game.users.activeGM.query("co2.endManeuverEffect", data)
  }

  /**
   * @param {object} data
   * @param {string} data.targetUuid
   * @param {string} data.slug
   */
  static async _handleQueryEndEffect({ targetUuid, slug } = {}) {
    const actor = fromUuidSync(targetUuid)
    if (!actor) return
    // Prise relâchée : la maintenir n'a plus de sens, sur la carte de la manœuvre comme sur celles des maintiens
    const released = game.messages.filter(
      (message) =>
        message.isOwner &&
        message.rolls[0]?.options.canHold &&
        !message.getFlag("co2", "released") &&
        message.system.customEffect?.slug === slug &&
        message.system.targetResults?.[0]?.uuid === targetUuid,
    )
    if (released.length > 0) await ChatMessage.implementation.updateDocuments(released.map(({ id }) => ({ _id: id, "flags.co2.released": true })))
    const effect = actor.system.currentEffects.find((e) => e.slug === slug)
    if (effect) await actor.deleteCustomEffect(effect)
  }

  /**
   * Ajoute à la carte d'une manœuvre réussie ses suites : précision et durée tirée aux dés, cases de l'assommement, boutons pour maintenir la prise et mettre fin à l'effet.
   *
   * @param {ChatMessage} message
   * @param {HTMLElement} html
   */
  static addFollowUps(message, html) {
    const { maneuver: maneuverId, canHold, choice, note, step } = message.rolls?.[0]?.options ?? {}
    const maneuver = maneuverId && ManeuverHandler.get(maneuverId)
    const [result] = message.system.targetResults ?? []
    const footer = html.querySelector(".card-footer")
    if (!maneuver || !footer) return

    const addButton = (icon, label, callback) => {
      const button = document.createElement("button")
      button.type = "button"
      button.classList.add("apply-btn", "maneuver-btn")
      const image = document.createElement("i")
      image.className = icon
      button.append(image, ` ${label}`)
      button.addEventListener("click", async (event) => {
        event.preventDefault()
        event.stopPropagation()
        button.disabled = true
        try {
          await callback()
        } finally {
          button.disabled = false
        }
      })
      footer.append(button)
    }

    const addLine = (text) => {
      const element = document.createElement("p")
      element.classList.add("maneuver-note")
      element.textContent = text
      footer.append(element)
    }

    if (step && step !== "feint") return ManeuverHold.addStepFollowUps(message, maneuver, addButton, addLine)
    WeaponManeuver.addFollowUps(message, maneuver, addButton)
    const targetActor = !step && result?.isSuccess && fromUuidSync(result.uuid)
    if (!targetActor) return

    const baseEffect = resolveManeuverEffect(maneuver, { choice })
    ManeuverHandler.#addNote(message, baseEffect, note, addLine)
    ManeuverHandler.#addKnockoutChoices(message, maneuver, footer)

    const isAttacker = game.user.isGM || Boolean(message.getAssociatedActor()?.isOwner)
    if (canHold && maneuver.hold && isAttacker && !message.getFlag("co2", "released"))
      addButton("fa-solid fa-hand-back-fist", game.i18n.localize("CO.maneuver.hold"), () => ManeuverHandler.hold(message))

    ManeuverHold.addFollowUps(message, maneuver, targetActor, addButton)

    // Mettre fin à l'effet, tant qu'il est présent sur la cible
    const { endLabel, endBy = "target" } = baseEffect ?? {}
    const slug = message.system.customEffect?.slug
    if (!endLabel || !targetActor.system.currentEffects.some((e) => e.slug === slug)) return
    if (!(endBy === "attacker" ? isAttacker : targetActor.isOwner)) return
    addButton("fa-solid fa-link-slash", game.i18n.localize(endLabel), () => ManeuverHandler.endEffect(targetActor, slug))
  }

  /**
   * Ajoute la durée tirée aux dés et la précision de l'effet, à ceux qui voient le résultat du test.
   *
   * @param {ChatMessage} message
   * @param {import("./maneuvers.mjs").ManeuverEffect|null} effect
   * @param {string|null} [note] Clé de traduction.
   * @param {Function} addLine
   */
  static #addNote(message, effect, note, addLine) {
    if (!game.user.isGM && game.settings.get("co2", "displayDifficulty") !== "all") return
    const { customEffect } = message.system
    const hasDuration = customEffect && (effect?.duration || effect?.critical?.duration)
    const lines = [hasDuration ? customEffect.summary : "", note ? game.i18n.localize(note) : ""].filter(Boolean)
    for (const line of lines) addLine(line)
  }

  /**
   * Ajoute les cases « Cible surprise » et « Arme contondante », pour le MJ seul : il confirme la surprise et peut corriger le choix du joueur.
   * Le test de la cible est demandé quand les effets sont appliqués.
   *
   * @param {ChatMessage} message
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {HTMLElement} footer
   */
  static #addKnockoutChoices(message, maneuver, footer) {
    const choices = ManeuverHandler.getKnockoutChoices(message)
    if (!choices || !maneuver.knockout || message.system.effectsApplied || !game.user.isGM) return
    const { ability, difficulty, bludgeoningDifficulty } = maneuver.knockout

    const container = document.createElement("div")
    container.classList.add("maneuver-knockout")
    const addCheckbox = (name, label, tooltip) => {
      const element = document.createElement("label")
      element.dataset.tooltip = tooltip
      const input = document.createElement("input")
      input.type = "checkbox"
      input.checked = choices[name]
      input.addEventListener("change", () => message.setFlag("co2", "knockout", { ...choices, [name]: input.checked }))
      element.append(input, ` ${label}`)
      container.append(element)
    }

    const abilityLabel = game.i18n.localize(`CO.abilities.long.${ability}`)
    addCheckbox("surprised", game.i18n.localize("CO.maneuver.surprised"), game.i18n.format("CO.maneuver.surprisedHint", { ability: abilityLabel }))
    if (choices.surprised)
      addCheckbox(
        "bludgeoning",
        game.i18n.localize("CO.maneuver.bludgeoning"),
        game.i18n.format("CO.maneuver.bludgeoningHint", { difficulty: bludgeoningDifficulty, base: difficulty }),
      )
    footer.prepend(container)
  }

  /**
   * Redessine les cartes des manœuvres faites contre un acteur dont les effets viennent de changer.
   * Le bouton qui met fin à l'effet dépend de la cible, pas du message : sans cela, il resterait affiché chez les autres joueurs.
   *
   * @param {COActor} targetActor
   */
  static refreshFollowUps(targetActor) {
    for (const message of game.messages) {
      const options = message.rolls[0]?.options
      if (!options?.maneuver || ![message.system.targetResults?.[0]?.uuid, options.held].includes(targetActor.uuid)) continue
      // Une carte pas encore chargée dans le tchat y serait ajoutée : elle se dessinera à jour en remontant le fil
      if (ui.chat.element?.querySelector(`.message[data-message-id="${message.id}"]`)) ui.chat.updateMessage(message)
    }
  }

  // #endregion
}
