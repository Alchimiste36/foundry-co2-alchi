import { SYSTEM } from "../config/system.mjs"
import { COAttackRoll } from "../documents/roll.mjs"
import ManeuverHandler from "./maneuver-handler.mjs"
import { getAttackTypes, hasPersistentEffect, resolveManeuverEffect } from "./maneuvers.mjs"
import Utils from "./utils.mjs"

/** Nom normalisé de l'arme « Mains nues », qui est un équipement comme un autre */
const UNARMED_SLUG = "mains-nues"

/**
 * @typedef {object} ManeuverWeapon
 * @property {string} id Identifiant de l'objet et indice de l'action.
 * @property {string} uuid UUID de l'objet.
 * @property {number} indice Indice de l'action.
 * @property {"unarmed"|"melee"|"ranged"} type
 * @property {string} name
 * @property {number} score Bonus d'attaque avec cette arme.
 *
 * @typedef {object} AttackManeuver Ce qu'une manœuvre change à l'attaque d'une arme, lu par `COActor#rollAttack`.
 * @property {string} id
 * @property {string} label Nom affiché.
 * @property {string|null} choice Effet choisi.
 * @property {number} malus Malus au test d'attaque, capacités comprises.
 * @property {number} criticalBonus Élargissement de la plage de réussite critique.
 * @property {number} fumble Plus haut résultat du d20 qui donne un échec critique.
 * @property {number|null} damageMultiplier Multiplicateur proposé sur la carte de dommages.
 * @property {boolean} ignoreDr La RD est décochée sur la carte de dommages.
 * @property {boolean} multipleTargets L'attaque vise toutes les cibles sélectionnées.
 * @property {"all"|"half"|null} ammunition Munitions consommées, une par défaut.
 * @property {{ uuid: string, indice: number, type: string }} weapon
 * @property {boolean} canRepeat Une seconde attaque est possible.
 */

/** Manœuvres faites avec l'attaque d'une arme, dont elles gardent les DM (COC2 p. 90-92, CTH p. 119-122). */
export default class WeaponManeuver {
  /**
   * Attaques d'un acteur utilisables pour une manœuvre : armes équipées d'un personnage, attaques d'une rencontre.
   * @param {COActor} actor
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @returns {ManeuverWeapon[]}
   */
  static getWeapons(actor, maneuver) {
    const items = actor.type === "encounter" ? actor.system.attacks : actor.equippedWeapons
    const allowed = getAttackTypes(maneuver)
    return items.flatMap((item) => {
      // Une arme à recharger après chaque tir ne permet pas deux attaques dans le tour
      const { properties, charges } = item.system
      if (maneuver.secondAttack && properties?.reloadable && charges.max <= 1) return []
      return item.system.actions.flatMap((action, indice) => {
        const resolver = action.resolvers.find(({ type }) => type === SYSTEM.RESOLVER_TYPE.attack.id)
        const type = item.system.slug === UNARMED_SLUG ? "unarmed" : action.type
        if (!resolver || !allowed.includes(type)) return []
        return [
          {
            id: `${item.id}.${indice}`,
            uuid: item.uuid,
            indice,
            type,
            name: [item.name, action.label].filter(Boolean).join(" - "),
            score: WeaponManeuver.#getScore(actor, item, resolver.skill.formula),
          },
        ]
      })
    })
  }

  /** Bonus d'attaque chiffré, 0 si la formule contient des dés ou dépend de la cible. */
  static #getScore(actor, item, formula) {
    if (actor.type === "encounter") return Number(Utils.prepareEncounterAttack(actor, item, { formula }).formula) || 0
    try {
      const roll = new Roll(Roll.replaceFormulaData(Utils.evaluateFormulaCustomValues(actor, formula || "0", item.uuid), actor.getRollData()))
      return roll.isDeterministic ? roll.evaluateSync().total : 0
    } catch {
      return 0
    }
  }

  /**
   * Lance la manœuvre : l'attaque de l'arme, précédée d'un test opposé pour une feinte.
   * @param {COActor} actor
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {import("./maneuver-handler.mjs").ManeuverOptions} options
   * @returns {Promise<ChatMessage|boolean|null>} Valeur vide si rien n'a été lancé.
   */
  static async start(actor, maneuver, options) {
    const label = game.i18n.localize(maneuver.label)
    const hasTarget = maneuver.multipleTargets ? game.user.targets.size > 0 : ManeuverHandler.getTarget(actor)
    if (!hasTarget) {
      ui.notifications.warn(game.i18n.format(maneuver.multipleTargets ? "CO.notif.warningManeuverTargets" : "CO.notif.warningManeuverTarget", { name: label }))
      return null
    }
    const weapons = WeaponManeuver.getWeapons(actor, maneuver)
    const weapon = weapons.find(({ id }) => id === options.weapon) ?? weapons[0]
    if (!weapon) {
      ui.notifications.warn(game.i18n.format("CO.notif.warningManeuverWeapon", { name: label }))
      return null
    }
    const attack = WeaponManeuver.#prepareAttack(actor, maneuver, weapon, options)
    return maneuver.feint ? WeaponManeuver.#feint(actor, maneuver, attack, options) : WeaponManeuver.#attack(actor, maneuver, attack)
  }

  /** @returns {AttackManeuver} */
  static #prepareAttack(actor, maneuver, weapon, options) {
    const { total } = ManeuverHandler.prepare(actor, maneuver, null, { ...options, weapon: weapon.id })
    const { id: choice = null, criticalBonus = 0, ignoreDr = false } = resolveManeuverEffect(maneuver, options) ?? {}
    return {
      id: maneuver.id,
      label: game.i18n.localize(maneuver.label),
      choice,
      malus: total,
      criticalBonus: criticalBonus + (maneuver.criticalBonus ?? 0),
      fumble: maneuver.fumble ?? 1,
      damageMultiplier: maneuver.damageMultiplier ?? null,
      ignoreDr,
      multipleTargets: Boolean(maneuver.multipleTargets),
      ammunition:
        maneuver.ammunition === "all" && ManeuverHandler.getCapacityBonus(actor, maneuver, weapon.type) > 0 && maneuver.modifierTarget ? "half" : (maneuver.ammunition ?? null),
      weapon: { uuid: weapon.uuid, indice: weapon.indice, type: weapon.type },
      canRepeat: Boolean(maneuver.secondAttack),
    }
  }

  /**
   * Ouvre la fenêtre d'attaque de l'arme, puis pose sur l'attaquant l'éventuel effet de la manœuvre.
   * @param {COActor} actor
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {AttackManeuver} attack
   * @returns {Promise<boolean>} L'attaque a-t-elle été lancée ?
   */
  static async #attack(actor, maneuver, attack) {
    const done = await actor.activateAction({ state: true, source: attack.weapon.uuid, indice: attack.weapon.indice, type: "attack", maneuver: attack })
    if (done !== true) return false
    if (maneuver.selfEffect) await actor.applyCustomEffect((await ManeuverHandler.createEffect(actor, { ...maneuver, id: `${maneuver.id}.self` }, maneuver.selfEffect)).toObject())
    return true
  }

  /**
   * Feinte : test opposé, puis attaque depuis la carte. La plage critique n'est élargie que si la feinte réussit.
   */
  static async #feint(actor, maneuver, attack, { rollMode } = {}) {
    const { ability, against } = maneuver.feint
    const label = game.i18n.localize("CO.maneuver.feint")
    const test = await actor.rollSkill(ability, { chatFlavor: `${attack.label} - ${label}`, rollMode, showResult: false, showOppositeRoll: false })
    if (!test) return null
    return ManeuverHandler.createMessage({
      actor,
      maneuver,
      target: ManeuverHandler.getTarget(actor),
      roll: COAttackRoll.fromTerms(test.roll.terms),
      dice: test.roll.options.dice ?? "standard",
      oppositeValue: `@oppose.${against}`,
      actionName: label,
      actionType: "",
      rollMode: test.roll.options.rollMode,
      tooltip: Utils.getTooltip(game.i18n.localize(`CO.abilities.long.${ability}`), actor.system.abilities[ability].value),
      rollOptions: { critical: Number(test.roll.options.critical) || SYSTEM.BASE_CRITICAL, step: "feint", attack },
    })
  }

  /**
   * Reporte la manœuvre sur les jets évalués, avant leur analyse : l'attaque porte la manœuvre, les dommages leur multiplicateur.
   * @param {AttackManeuver} attack
   * @param {COAttackRoll[]} rolls Jet d'attaque, puis jet de dommages éventuel.
   */
  static markRolls(attack, [attackRoll, damageRoll]) {
    Object.assign(attackRoll.options, { maneuver: attack.id, choice: attack.choice, fumble: attack.fumble, attack })
    if (damageRoll && attack.damageMultiplier) damageRoll.options.damageMultiplier = attack.damageMultiplier
  }

  /**
   * Effet de la manœuvre sur la cible, à poser depuis la carte d'attaque.
   * @param {COActor} actor
   * @param {AttackManeuver} attack
   * @param {boolean} isCritical
   * @returns {Promise<{ customEffect: object, additionalEffect: object, note: string|null }|null>} `null` si la manœuvre ne pose aucun effet.
   */
  static async prepareEffect(actor, attack, isCritical) {
    const maneuver = ManeuverHandler.get(attack.id)
    const effect = maneuver && resolveManeuverEffect(maneuver, { choice: attack.choice, isCritical })
    if (!hasPersistentEffect(effect)) return null
    return { ...(await ManeuverHandler.prepareEffectData(actor, maneuver, effect)), note: effect.note ?? null }
  }

  /**
   * Suites d'une carte : attaquer après une feinte, ou seconde attaque.
   * @param {ChatMessage} message
   * @param {import("./maneuvers.mjs").Maneuver} maneuver
   * @param {Function} addButton
   */
  static addFollowUps(message, maneuver, addButton) {
    const { attack, step } = message.rolls[0].options
    const actor = message.getAssociatedActor()
    if (!attack || !actor?.isOwner || !message.isOwner || message.getFlag("co2", "attacked")) return
    const run = async (data) => {
      if (await WeaponManeuver.#attack(actor, maneuver, data)) await message.setFlag("co2", "attacked", true)
    }
    if (step === "feint") {
      const [result] = message.system.targetResults
      if (!result || result.needsOppositeRoll) return
      addButton("fa-solid fa-swords", game.i18n.localize("CO.maneuver.attack"), () => run({ ...attack, criticalBonus: result.isSuccess ? attack.criticalBonus : 0 }))
    } else if (attack.canRepeat) {
      addButton("fa-solid fa-swords", game.i18n.localize("CO.maneuver.secondAttack"), () => run({ ...attack, canRepeat: false }))
    }
  }
}
