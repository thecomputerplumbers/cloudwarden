import type { VaultItem } from "./crypto/cipher.ts"

export const PERSONAL_VAULT = "personal"

/** What the sidebar and search box select. Vault selection is separate: it is saved per account. */
export interface ItemFilter {
  view:
    | "all"
    | "favorites"
    | "login"
    | "card"
    | "identity"
    | "note"
    | "sshKey"
    | "trash"
  folderId?: string | null
  collectionId?: string
  query: string
}

export const vaultOf = (item: Pick<VaultItem, "organizationId">) =>
  item.organizationId ?? PERSONAL_VAULT

const hostOf = (uri: string) => {
  try {
    return new URL(uri.includes("://") ? uri : `https://${uri}`).hostname
  } catch {
    return uri
  }
}

// The store replaces the array on edits. Keep the lazy index only as long as its snapshot.
const searchIndexes = new WeakMap<readonly VaultItem[], string[]>()

function searchIndex(items: readonly VaultItem[]) {
  let index = searchIndexes.get(items)
  if (!index) {
    index = []
    searchIndexes.set(items, index)
  }
  return index
}

function searchableText(item: VaultItem) {
  return [
    item.name,
    item.login?.username,
    ...(item.login?.uris ?? []).map((entry) => hostOf(entry.uri)),
    item.card?.brand,
    item.identity?.email,
    item.notes,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
}

/** Vault badges include excluded vaults. All other counts follow the selection. */
export function sidebarCounts(
  items: VaultItem[],
  excluded: ReadonlySet<string>
) {
  const vaults = new Map<string, number>()
  const folders = new Map<string, number>()
  const collections = new Map<string, number>()
  const views: Record<ItemFilter["view"], number> = {
    all: 0,
    favorites: 0,
    trash: 0,
    login: 0,
    card: 0,
    identity: 0,
    note: 0,
    sshKey: 0,
  }
  function add(counts: Map<string, number>, id: string) {
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  for (const item of items) {
    const id = vaultOf(item)
    if (!item.deleted) add(vaults, id)
    if (excluded.has(id)) continue
    if (item.deleted) {
      views.trash++
      continue
    }
    views.all++
    if (item.favorite) views.favorites++
    if (item.kind !== "unknown") views[item.kind]++
    if (item.folderId !== null) add(folders, item.folderId)
    const ids = item.collectionIds
    for (const collection of ids.length > 1 ? new Set(ids) : ids)
      add(collections, collection)
  }
  return { vaults, folders, collections, views }
}

/** The items to list: in a selected vault, in the chosen view, folder or collection, and matching the search. */
export function visibleItems(
  items: readonly VaultItem[],
  excluded: ReadonlySet<string>,
  filter: ItemFilter
) {
  const terms = filter.query.toLowerCase().split(/\s+/).filter(Boolean)
  const index = terms.length ? searchIndex(items) : null
  return items.filter((item, position) => {
    if (excluded.has(vaultOf(item))) return false
    if (filter.view === "trash") {
      if (!item.deleted) return false
    } else {
      if (item.deleted) return false
      if (filter.view === "favorites" && !item.favorite) return false
      if (
        filter.view !== "all" &&
        filter.view !== "favorites" &&
        item.kind !== filter.view
      )
        return false
    }
    if (filter.folderId !== undefined && item.folderId !== filter.folderId)
      return false
    if (
      filter.collectionId !== undefined &&
      !item.collectionIds.includes(filter.collectionId)
    )
      return false
    if (!index) return true
    const text = (index[position] ??= searchableText(item))
    for (const term of terms) if (!text.includes(term)) return false
    return true
  })
}

/** Toggles one vault in a selection. The last selected vault cannot be turned off: an empty vault view helps nobody. */
export function toggleVault(
  excluded: ReadonlySet<string>,
  vaultIds: string[],
  vaultId: string
) {
  const next = new Set(excluded)
  if (next.has(vaultId)) next.delete(vaultId)
  else if (vaultIds.filter((id) => !next.has(id)).length > 1) next.add(vaultId)
  return next
}

/** Shows only one vault: every other one is excluded. */
export const onlyVault = (vaultIds: string[], vaultId: string) =>
  new Set(vaultIds.filter((id) => id !== vaultId))
