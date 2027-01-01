import { canCross, type TrustEntry } from '../../store/ydoc'

/** Where things stand with a contact, from this user's side. */
export function trustLabel(contactId: string, entry: TrustEntry): string {
  if (entry.syncStatus === 'pending') return 'request sent'
  if (!canCross(contactId, 'thread-sync').ok) return "you're not sharing"
  return entry.tier === 'close' ? "you're sharing · close" : "you're sharing"
}
