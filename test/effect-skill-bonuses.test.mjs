import test from "node:test"
import assert from "node:assert/strict"

// Bouchon de Foundry : toute classe ou fonction demandée existe, sans rien faire
const stub = () =>
  new Proxy(class {}, {
    get: (target, key) => (key in target ? target[key] : key === Symbol.toPrimitive ? () => "" : stub()),
    apply: () => stub(),
  })

class DataModel {
  constructor(data = {}, { parent = null } = {}) {
    Object.assign(this, data)
    this.parent = parent
  }
}
const foundryStub = stub()
globalThis.foundry = new Proxy({}, { get: (target, key) => (key === "abstract" ? { DataModel, TypeDataModel: DataModel } : foundryStub[key]) })
for (const name of ["Actor", "Item", "Roll", "ChatMessage", "Hooks", "ui"]) globalThis[name] = stub()
globalThis.CONFIG = { statusEffects: [] }
globalThis.CONST = { CHAT_MESSAGE_STYLES: {}, TOKEN_DISPOSITIONS: {} }
globalThis.game = { i18n: { localize: (key) => key } }

const { default: COActor } = await import("../module/documents/actor.mjs")
const { default: CustomEffectData } = await import("../module/models/schemas/custom-effect.mjs")

const createEffect = (name, source, modifierSource, target = "for", value = -2) => {
  const effect = new CustomEffectData({ name, source })
  effect.modifiers = [Object.assign(new DataModel({ source: modifierSource, target, additionalInfos: "" }, { parent: effect }), { evaluate: () => value })]
  return effect
}

const getBonuses = (ability, ...currentEffects) => {
  const system = { currentEffects, skillModifiers: currentEffects.flatMap((effect) => effect.modifiers) }
  return COActor.prototype.getSkillBonuses.call({ system, hasEffect: () => false }, ability).map(({ name, value }) => ({ name, value }))
}

test("le malus d'un effet est proposé quand le lanceur est un token lié", () => {
  assert.deepEqual(getBonuses("for", createEffect("Saper les forces", "Actor.a.Item.b", "Actor.a.Item.b")), [{ name: "Saper les forces", value: -2 }])
})

test("le malus d'un effet est proposé quand le lanceur est un token non lié", () => {
  const effect = createEffect("Saper les forces", "Scene.s.Token.t.Actor.a.Item.b", "Actor.a.Item.b")
  assert.deepEqual(getBonuses("for", effect), [{ name: "Saper les forces", value: -2 }])
  assert.deepEqual(getBonuses("agi", effect), [])
})

test("deux effets de la même capacité gardent chacun leur nom", () => {
  const source = "Actor.a.Item.b"
  assert.deepEqual(getBonuses("for", createEffect("Premier", source, source), createEffect("Second", source, source, "all", -1)), [
    { name: "Premier", value: -2 },
    { name: "Second", value: -1 },
  ])
})
