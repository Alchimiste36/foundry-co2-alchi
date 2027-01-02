import test from "node:test"
import assert from "node:assert/strict"
import {
  computeManeuverModifiers,
  countTrailing,
  getAmmunitionCost,
  getAttackTypes,
  getBestAbility,
  getKnockoutTest,
  getPushDistance,
  getSizeModifier,
  getThrowDistance,
  hasPersistentEffect,
  isAgainstDefense,
  resolveManeuverEffect,
} from "../module/helpers/maneuvers.mjs"

const sizeOrder = ["tiny", "verySmall", "small", "medium", "large", "huge", "colossal"]
const overturn = { id: "overturn", label: "", modifier: -5, quadrupedModifier: -10, size: true }
const distract = { id: "distract", label: "", ability: "cha" }
const abilities = { for: 3, agi: 1, cha: 2 }
const total = (maneuver, context) => computeManeuverModifiers(maneuver, { abilities, sizeOrder, ...context }).total

test("taille : le plus petit est désavantagé, de 5 par catégorie", () => {
  assert.equal(getSizeModifier("medium", "large", sizeOrder), -5)
  assert.equal(getSizeModifier("large", "medium", sizeOrder), 5)
  assert.equal(getSizeModifier("small", "huge", sizeOrder), -15)
  assert.equal(getSizeModifier("medium", "medium", sizeOrder), 0)
  assert.equal(getSizeModifier("medium", null, sizeOrder), 0)
  assert.equal(getSizeModifier("", "large", sizeOrder), 0)
})

test("la taille ne compte que pour les manœuvres concernées", () => {
  assert.equal(total(overturn, { attackerSize: "medium", targetSize: "large" }), -10)
  assert.equal(total(distract, { attackerSize: "medium", targetSize: "large" }), 2)
})

test("quadrupède : -10 remplace le -5 de Renverser, sans effet sur les autres manœuvres", () => {
  assert.equal(total(overturn, { quadruped: true }), -10)
  assert.equal(total({ id: "disarm", modifier: -5 }, { quadruped: true }), -5)
})

test("répétition : rien à la première tentative, puis -5 cumulatif", () => {
  assert.deepEqual(
    [0, 1, 2].map((attempts) => total(overturn, { attempts })),
    [-5, -10, -15],
  )
})

test("finesse : l'AGI remplace la FOR", () => {
  assert.equal(total(overturn, { finesse: true }), -7)
  // Attaque de contact déjà réglée sur l'AGI : rien à remplacer
  assert.equal(total(overturn, { finesse: true, meleeAbility: "agi" }), total(overturn))
})

test("le détail omet les lignes nulles et son total est exact", () => {
  const context = { abilities, sizeOrder, attackerSize: "large", targetSize: "medium", attempts: 1, freeModifier: "2" }
  assert.deepEqual(computeManeuverModifiers(overturn, context), {
    modifiers: [
      { id: "maneuver", value: -5 },
      { id: "size", value: 5 },
      { id: "repetition", value: -5 },
      { id: "free", value: 2 },
    ],
    total: -3,
  })
  assert.deepEqual(computeManeuverModifiers({ id: "hinder" }), { modifiers: [], total: 0 })
})

const push = { id: "push", label: "", push: { ability: "for", bonus: 3 } }

test("repousser : recul de FOR + 3 m, perdu en DEF si la cible est acculée", () => {
  assert.equal(getPushDistance(push, abilities), 6)
  assert.equal(getPushDistance(push, { for: -5 }), 0)
  assert.equal(getPushDistance(overturn, abilities), 0)
  assert.equal(resolveManeuverEffect(push, { abilities }), null)
  assert.deepEqual(resolveManeuverEffect(push, { abilities, cornered: true }), { modifiers: [{ subtype: "combat", target: "def", value: -6 }] })
  assert.equal(resolveManeuverEffect(push, { abilities: { for: -5 }, cornered: true }), null)
})

test("effet au choix : le premier par défaut", () => {
  const hinder = { id: "hinder", label: "", choices: [{ id: "slowed" }, { id: "attack" }] }
  assert.equal(resolveManeuverEffect(hinder, { choice: "attack" }).id, "attack")
  assert.equal(resolveManeuverEffect(hinder).id, "slowed")
  assert.equal(resolveManeuverEffect(hinder, { choice: "inconnu" }).id, "slowed")
  assert.equal(resolveManeuverEffect(distract), null)
})

test("assommer : test réservé à une cible de niveau inférieur, plus difficile avec une arme contondante", () => {
  const stun = { id: "stun", label: "", knockout: { ability: "con", difficulty: 10, bludgeoningDifficulty: 15 } }
  assert.deepEqual(getKnockoutTest(stun, { weaker: true }), { ability: "con", difficulty: 10 })
  assert.deepEqual(getKnockoutTest(stun, { weaker: true, bludgeoning: true }), { ability: "con", difficulty: 15 })
  assert.equal(getKnockoutTest(stun, { weaker: false }), null)
  assert.equal(getKnockoutTest(overturn, { weaker: true }), null)
})

test("une cible acculée reçoit les états déclarés par la manœuvre, en plus du malus en DEF", () => {
  const push = { id: "push", push: { ability: "for", bonus: 3, statuses: ["cornered"] } }
  assert.deepEqual(resolveManeuverEffect(push, { abilities: { for: 3 }, cornered: true }), {
    modifiers: [{ subtype: "combat", target: "def", value: -6 }],
    statuses: ["cornered"],
  })
})

test("manœuvre contre la DEF : déclarée par le module, test opposé sinon", () => {
  assert.equal(isAgainstDefense({ id: "blind", against: "defense" }), true)
  assert.equal(isAgainstDefense(overturn), false)
  assert.deepEqual(getAttackTypes({ id: "blind", attackTypes: ["melee"] }), ["melee"])
  assert.deepEqual(getAttackTypes(overturn), ["melee", "ranged", "magical"])
})

test("réussite critique : remplace seulement ce qu'elle change", () => {
  const stun = { id: "stun", effect: { statuses: ["unconscious"], duration: "1d4", critical: { unit: "minute" } } }
  assert.equal(resolveManeuverEffect(stun).unit, undefined)
  const critical = resolveManeuverEffect(stun, { isCritical: true })
  assert.deepEqual([critical.statuses, critical.duration, critical.unit], [["unconscious"], "1d4", "minute"])
  // Sans effet critique déclaré, celui d'une réussite simple
  assert.deepEqual(resolveManeuverEffect({ id: "hold", effect: { statuses: ["immobilized"] } }, { isCritical: true }), { statuses: ["immobilized"] })
  assert.equal(resolveManeuverEffect(distract, { isCritical: true }), null)
})

test("projeter : FOR + 3 m, pour le seul effet qui projette", () => {
  const thrown = { id: "throw", throw: { ability: "for", bonus: 3 } }
  const maneuver = { id: "overturn", choices: [{ id: "overturn" }, thrown] }
  assert.equal(getThrowDistance(resolveManeuverEffect(maneuver, { choice: "throw" }), abilities), 6)
  assert.equal(getThrowDistance(resolveManeuverEffect(maneuver), abilities), 0)
  assert.equal(getThrowDistance(thrown, { for: -5 }), 0)
  assert.equal(getThrowDistance(null, abilities), 0)
})

test("capacités : elles réduisent le malus sans le changer en bonus", () => {
  const stun = { id: "stun", modifier: -5 }
  assert.equal(total(stun, { capacity: 3 }), -2)
  assert.equal(total(stun, { capacity: 8 }), 0)
  assert.equal(total({ id: "distract" }, { capacity: 3 }), 0)
})

test("un effet sans état, modificateur ni durée illimitée ne se pose pas", () => {
  assert.equal(hasPersistentEffect(null), false)
  assert.equal(hasPersistentEffect({ ignoreDr: true }), false)
  assert.equal(hasPersistentEffect({ statuses: [] }), false)
  assert.equal(hasPersistentEffect({ statuses: ["blind"] }), true)
  assert.equal(hasPersistentEffect({ modifiers: [{}] }), true)
  assert.equal(hasPersistentEffect({ lasting: true }), true)
})

test("meilleure caractéristique permise, la première à égalité", () => {
  assert.equal(getBestAbility({ for: 1, agi: 3 }, ["for", "agi"]), "agi")
  assert.equal(getBestAbility({ for: 2, agi: 2 }, ["for", "agi"]), "for")
  assert.equal(getBestAbility({ for: 1, agi: 3 }, ["for"]), "for")
  assert.equal(getBestAbility({ for: -2, agi: -1 }, ["for", "agi"]), "agi")
})

test("échecs consécutifs : seuls ceux de la fin comptent", () => {
  assert.equal(countTrailing([]), 0)
  assert.equal(countTrailing([true, true]), 2)
  assert.equal(countTrailing([true, false, true]), 1)
  assert.equal(countTrailing([true, false]), 0)
})

test("munitions : une, tout le chargeur, ou sa moitié arrondie au supérieur", () => {
  assert.equal(getAmmunitionCost(null, { current: 10, max: 15 }), 1)
  assert.equal(getAmmunitionCost("all", { current: 10, max: 15 }), 10)
  assert.equal(getAmmunitionCost("half", { current: 10, max: 15 }), 8)
  assert.equal(getAmmunitionCost("half", { current: 5, max: 15 }), 5)
})
