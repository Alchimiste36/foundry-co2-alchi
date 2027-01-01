/**
 * Calcul du modificateur et de l'effet d'une manœuvre de combat (COF2 p. 217-218, COC2 p. 90-92).
 * Fonctions pures, sans dépendance à Foundry, pour être testables en dehors du jeu.
 *
 * Les manœuvres sont apportées par un module de contenu, dans `game.system.CONST.maneuvers`.
 *
 * @typedef {object} Maneuver
 * @property {string} id Identifiant, aussi utilisé comme clé du compteur de tentatives.
 * @property {string} label Clé de traduction du nom.
 * @property {string} [img] Image de la carte de tchat.
 * @property {"opposed"|"defense"} [against="opposed"] Test opposé d'attaque (COF2), ou attaque contre la DEF de la cible (COC2). Contre la DEF, les réussites critiques comptent, mais ni la finesse ni la répétition.
 * @property {("melee"|"ranged"|"magical")[]} [attackTypes] Attaques possibles, toutes par défaut.
 * @property {string} [weapons] Clé de traduction des armes permises par le livre : un simple rappel dans la fenêtre.
 * @property {number} [modifier=0] Modificateur propre à la manœuvre.
 * @property {number} [quadrupedModifier] Modificateur qui le remplace contre un quadrupède.
 * @property {string} [ability] Caractéristique de l'attaquant ajoutée au test (Distraire : `cha`).
 * @property {boolean} [size=false] La différence de taille modifie-t-elle le test ?
 * @property {string} [description] Clé de traduction du résumé de l'effet.
 * @property {string} [effectLabel] Clé de traduction du nom de l'effet posé sur la cible (Distraire : « Distrait »), `label` par défaut.
 * @property {ManeuverEffect} [effect] Effet posé sur la cible en cas de réussite.
 * @property {ManeuverChoice[]} [choices] Effets au choix de l'attaquant, à la place de `effect`.
 * @property {{ ability: string, bonus: number, statuses?: string[] }} [push] Recul de la cible, en mètres : caractéristique de l'attaquant + bonus. Une cible acculée perd autant en DEF, et reçoit les états `statuses`.
 * @property {{ ability: string }} [hold] La prise peut être maintenue par un test opposé de cette caractéristique, contre une cible de NC inférieur au niveau de l'attaquant.
 * @property {{ ability: string, difficulty: number, bludgeoningDifficulty: number }} [knockout] Test d'une cible surprise et de niveau (ou NC) inférieur à celui de l'attaquant, sous peine d'être assommée.
 *
 * @typedef {object} ManeuverEffect
 * @property {string[]} [statuses] États posés.
 * @property {{ subtype: string, target: string, value: number }[]} [modifiers] Modificateurs posés.
 * @property {boolean} [lasting=false] L'effet dure jusqu'à ce qu'on y mette fin.
 * @property {string} [duration="1"] Durée, en nombre ou en dés (« 1d4 + 1 »).
 * @property {"round"|"minute"} [unit="round"] Unité de la durée.
 * @property {{ ability: string, bonus: number }} [throw] Distance de projection de la cible, en mètres : caractéristique de l'attaquant + bonus.
 * @property {string} [note] Clé de traduction d'une précision affichée sur la carte d'une manœuvre réussie.
 * @property {ManeuverEffect} [critical] Ce qui change sur une réussite critique.
 * @property {string} [endLabel] Clé de traduction du bouton qui y met fin, sur la carte de tchat.
 * @property {"target"|"attacker"} [endBy="target"] Qui peut y mettre fin, en plus du MJ.
 *
 * @typedef {ManeuverEffect & { id: string, label: string }} ManeuverChoice
 *
 * @typedef {object} ManeuverModifier
 * @property {"maneuver"|"quadruped"|"ability"|"finesse"|"size"|"repetition"|"free"} id
 * @property {number} value
 */

/** Attaques possibles pour une manœuvre qui n'en précise aucune */
const ATTACK_TYPES = ["melee", "ranged", "magical"]

/** Modificateur par catégorie de taille d'écart */
export const SIZE_STEP = 5

/** Malus par tentative déjà faite contre la même cible */
export const REPETITION_STEP = 5

/** Seuil de critique qu'aucun d20 n'atteint : une manœuvre n'a pas de réussite critique (p. 217). `Infinity` ne survit pas au JSON d'un jet. */
export const NO_CRITICAL = 21

/**
 * Modificateur dû à la taille : le plus petit des deux est désavantagé (p. 218).
 *
 * @param {string|null|undefined} attackerSize Taille de l'attaquant.
 * @param {string|null|undefined} targetSize Taille de la cible.
 * @param {string[]} order Tailles, de la plus petite à la plus grande.
 * @returns {number} 0 si l'une des tailles est inconnue.
 */
export function getSizeModifier(attackerSize, targetSize, order) {
  const attacker = order.indexOf(attackerSize)
  const target = order.indexOf(targetSize)
  if (attacker === -1 || target === -1) return 0
  return (attacker - target) * SIZE_STEP
}

/**
 * Détail des modificateurs du test de l'attaquant. Les lignes nulles sont omises.
 *
 * @param {Maneuver} maneuver
 * @param {object} [context={}]
 * @param {Record<string, number>} [context.abilities={}] Valeurs des caractéristiques de l'attaquant.
 * @param {string} [context.attackerSize]
 * @param {string} [context.targetSize]
 * @param {string[]} [context.sizeOrder=[]] Tailles, de la plus petite à la plus grande.
 * @param {number} [context.attempts=0] Tentatives de cette manœuvre déjà faites contre la cible, tous attaquants confondus.
 * @param {boolean} [context.quadruped=false] La cible est-elle un quadrupède ?
 * @param {boolean} [context.finesse=false] L'AGI remplace-t-elle la caractéristique de l'attaque au contact ?
 * @param {string} [context.meleeAbility="for"] Caractéristique de l'attaque au contact, réglable sur la fiche.
 * @param {number} [context.freeModifier=0] Modificateur libre.
 * @returns {{ modifiers: ManeuverModifier[], total: number }}
 */
export function computeManeuverModifiers(
  maneuver,
  { abilities = {}, attackerSize, targetSize, sizeOrder = [], attempts = 0, quadruped = false, finesse = false, meleeAbility = "for", freeModifier = 0 } = {},
) {
  const againstQuadruped = quadruped && maneuver.quadrupedModifier !== undefined
  const modifiers = [
    againstQuadruped ? { id: "quadruped", value: maneuver.quadrupedModifier } : { id: "maneuver", value: maneuver.modifier ?? 0 },
    { id: "ability", value: maneuver.ability ? (abilities[maneuver.ability] ?? 0) : 0 },
    { id: "finesse", value: finesse ? (abilities.agi ?? 0) - (abilities[meleeAbility] ?? 0) : 0 },
    { id: "size", value: maneuver.size ? getSizeModifier(attackerSize, targetSize, sizeOrder) : 0 },
    { id: "repetition", value: -attempts * REPETITION_STEP },
    { id: "free", value: Number(freeModifier) || 0 },
  ].filter(({ value }) => value !== 0)
  return { modifiers, total: modifiers.reduce((sum, { value }) => sum + value, 0) }
}

/**
 * La manœuvre est-elle une attaque contre la DEF, et non un test opposé ?
 *
 * @param {Maneuver} maneuver
 * @returns {boolean}
 */
export function isAgainstDefense(maneuver) {
  return maneuver.against === "defense"
}

/**
 * Attaques possibles pour une manœuvre.
 *
 * @param {Maneuver} maneuver
 * @returns {string[]}
 */
export function getAttackTypes(maneuver) {
  return maneuver.attackTypes ?? ATTACK_TYPES
}

/**
 * Distance de projection de la cible, en mètres.
 *
 * @param {ManeuverEffect|null} effect
 * @param {Record<string, number>} abilities Valeurs des caractéristiques de l'attaquant.
 * @returns {number} 0 si l'effet ne projette pas.
 */
export function getThrowDistance(effect, abilities) {
  if (!effect?.throw) return 0
  return Math.max(0, (abilities[effect.throw.ability] ?? 0) + effect.throw.bonus)
}

/**
 * Recul imposé à la cible, en mètres.
 *
 * @param {Maneuver} maneuver
 * @param {Record<string, number>} abilities Valeurs des caractéristiques de l'attaquant.
 * @returns {number} 0 si la manœuvre ne repousse pas.
 */
export function getPushDistance(maneuver, abilities) {
  if (!maneuver.push) return 0
  return Math.max(0, (abilities[maneuver.push.ability] ?? 0) + maneuver.push.bonus)
}

/**
 * Effet à poser sur la cible en cas de réussite.
 *
 * @param {Maneuver} maneuver
 * @param {object} [context={}]
 * @param {string} [context.choice] Effet choisi, le premier de la liste par défaut.
 * @param {boolean} [context.cornered=false] La cible est-elle acculée ?
 * @param {Record<string, number>} [context.abilities={}] Valeurs des caractéristiques de l'attaquant.
 * @param {boolean} [context.isCritical=false] Le test est-il une réussite critique ?
 * @returns {ManeuverEffect|ManeuverChoice|null} `null` si rien n'est à poser.
 */
export function resolveManeuverEffect(maneuver, { choice, cornered = false, abilities = {}, isCritical = false } = {}) {
  const effect = getBaseEffect(maneuver, { choice, cornered, abilities })
  return isCritical && effect?.critical ? { ...effect, ...effect.critical } : effect
}

/** Effet d'une réussite simple. */
function getBaseEffect(maneuver, { choice, cornered, abilities }) {
  if (maneuver.choices?.length > 0) return maneuver.choices.find(({ id }) => id === choice) ?? maneuver.choices[0]
  if (maneuver.push) {
    const distance = getPushDistance(maneuver, abilities)
    if (!cornered || distance <= 0) return null
    const effect = { modifiers: [{ subtype: "combat", target: "def", value: -distance }] }
    return maneuver.push.statuses ? { ...effect, statuses: maneuver.push.statuses } : effect
  }
  return maneuver.effect ?? null
}

/**
 * Test que la cible, si elle est surprise, doit réussir pour ne pas être assommée (p. 218).
 *
 * @param {Maneuver} maneuver
 * @param {object} context
 * @param {boolean} context.weaker Le niveau (ou NC) de la cible est-il inférieur à celui de l'attaquant ?
 * @param {boolean} [context.bludgeoning=false] L'arme de l'attaquant inflige-t-elle des DM contondants ?
 * @returns {{ ability: string, difficulty: number }|null} `null` si la cible ne risque rien, même surprise.
 */
export function getKnockoutTest(maneuver, { weaker, bludgeoning = false }) {
  if (!maneuver.knockout || !weaker) return null
  const { ability, difficulty, bludgeoningDifficulty } = maneuver.knockout
  return { ability, difficulty: bludgeoning ? bludgeoningDifficulty : difficulty }
}
