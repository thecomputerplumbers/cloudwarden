import assert from "node:assert/strict"
import { test } from "node:test"
import {
  onlyVault,
  sidebarCounts,
  toggleVault,
  visibleItems,
} from "../apps/web/vault/filter.ts"

const item = (name, extra = {}) => ({
  id: name,
  name,
  kind: "login",
  organizationId: null,
  folderId: null,
  collectionIds: [],
  favorite: false,
  deleted: false,
  notes: null,
  login: { username: null, password: null, totp: null, uris: [] },
  card: null,
  identity: null,
  ...extra,
})
const items = [
  item("GitHub", {
    login: {
      username: "seth",
      password: null,
      totp: null,
      uris: [{ uri: "https://github.com/login", match: null }],
    },
    favorite: true,
  }),
  item("Router", { organizationId: "org-a", collectionIds: ["col-1"] }),
  item("Family Netflix", { organizationId: "org-b" }),
  item("Old bank", { deleted: true }),
  item("Visa", { kind: "card", card: { brand: "Visa" } }),
]
const names = (list) => list.map((entry) => entry.name)
const all = { view: "all", query: "" }

test("sidebar badges count live vaults, selected memberships and trash separately", () => {
  const counts = sidebarCounts(
    [
      ...items,
      item("Shared", {
        collectionIds: ["a", "b", "a"],
        organizationId: "org-b",
      }),
      item("Locked", { kind: "unknown", folderId: "work" }),
      item("Deleted", { organizationId: "org-a", deleted: true }),
    ],
    new Set(["org-a"])
  )
  assert.deepEqual(Object.fromEntries(counts.vaults), {
    personal: 3,
    "org-a": 1,
    "org-b": 2,
  })
  assert.deepEqual(Object.fromEntries(counts.collections), { a: 1, b: 1 })
  assert.deepEqual(Object.fromEntries(counts.folders), { work: 1 })
  assert.deepEqual(counts.views, {
    all: 5,
    favorites: 1,
    login: 3,
    card: 1,
    identity: 0,
    note: 0,
    sshKey: 0,
    trash: 1,
  })
})

test("search follows edits with the same item ID and matches hosts, not paths", () => {
  const search = (entry, query) =>
    visibleItems([entry], new Set(), { ...all, query })
  const original = items[0]
  assert.deepEqual(search(original, "COM  Seth"), [original])
  assert.deepEqual(search(original, "login"), [])
  const edited = { ...original, login: null, name: "Updated" }
  assert.deepEqual(search(edited, "github"), [])
  assert.deepEqual(search(edited, "updated"), [edited])
})

test("every vault is shown until one is left out", () => {
  assert.deepEqual(names(visibleItems(items, new Set(), all)), [
    "GitHub",
    "Router",
    "Family Netflix",
    "Visa",
  ])
  assert.deepEqual(names(visibleItems(items, new Set(["org-b"]), all)), [
    "GitHub",
    "Router",
    "Visa",
  ])
  assert.deepEqual(names(visibleItems(items, new Set(["personal"]), all)), [
    "Router",
    "Family Netflix",
  ])
})

test("views, collections, trash, and search narrow within the selected vaults", () => {
  assert.deepEqual(
    names(visibleItems(items, new Set(), { view: "favorites", query: "" })),
    ["GitHub"]
  )
  assert.deepEqual(
    names(visibleItems(items, new Set(), { view: "card", query: "" })),
    ["Visa"]
  )
  assert.deepEqual(
    names(visibleItems(items, new Set(), { view: "trash", query: "" })),
    ["Old bank"]
  )
  assert.deepEqual(
    names(
      visibleItems(items, new Set(), {
        view: "all",
        collectionId: "col-1",
        query: "",
      })
    ),
    ["Router"]
  )
  assert.deepEqual(
    names(
      visibleItems(items, new Set(), { view: "all", query: "github seth" })
    ),
    ["GitHub"]
  )
  assert.deepEqual(
    names(
      visibleItems(items, new Set(["personal"]), {
        view: "all",
        query: "github",
      })
    ),
    []
  )
})

test("toggling keeps at least one vault selected; 'only' leaves out the rest", () => {
  const vaults = ["personal", "org-a", "org-b"]
  let excluded = toggleVault(new Set(), vaults, "org-b")
  assert.deepEqual([...excluded], ["org-b"])
  excluded = toggleVault(excluded, vaults, "org-a")
  assert.deepEqual([...excluded].sort(), ["org-a", "org-b"])
  assert.deepEqual(
    [...toggleVault(excluded, vaults, "personal")].sort(),
    ["org-a", "org-b"],
    "the last vault stays on"
  )
  assert.deepEqual([...toggleVault(excluded, vaults, "org-a")], ["org-b"])
  assert.deepEqual([...onlyVault(vaults, "org-a")].sort(), [
    "org-b",
    "personal",
  ])
})
