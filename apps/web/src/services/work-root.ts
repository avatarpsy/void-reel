/**
 * WHERE THE OPEN AVATAR'S WORK LIVES: `folders/{folderId}`.
 *
 * Projects, music and reviews belong to an avatar, not to a person (17 Dec 2026), and the
 * database refuses the old `users/{uid}/…` place. This frame works in the tab's avatar: the one
 * the page around it keeps in sessionStorage (website `utils/tab-avatar.ts`, and
 * `public/vs-tab-avatar.js`, which puts the same one on every server call), else the account's.
 */
import { doc, getDoc } from "firebase/firestore";
import { db } from "../config/firebase-config";

function stored(store: () => Storage, key: string, uid: string): string {
  try {
    const v = JSON.parse(store().getItem(key) || "null");
    return v && v.uid === uid ? String(v.id || "") : "";
  } catch {
    return ""; // storage off, or another shape
  }
}

function tabAvatar(uid: string): string {
  try {
    const named = new URLSearchParams(window.location.search).get("avatar");
    if (named) return named;
  } catch { /* no page */ }
  return stored(() => window.sessionStorage, "vs.tabAvatar", uid)
    || stored(() => window.localStorage, "vs.lastAvatar", uid);
}

const found = new Map<string, Promise<string>>();

/** The first part of a Firestore path to the open avatar's work: `collection(db, await workRoot(uid), "scene_lists")`. */
export async function workRoot(uid: string): Promise<string> {
  let avatarId = tabAvatar(uid);
  if (!avatarId) {
    const current = (await getDoc(doc(db, "users", uid))).data()?.currentAvatar;
    avatarId = String((typeof current === "string" ? current : current?.id ?? current?.avatarId) || "");
  }
  if (!avatarId) throw new Error("No avatar is open.");
  const key = `${uid}/${avatarId}`;
  let root = found.get(key);
  if (!root) {
    // The person's own row for this avatar (owner or partner): it exists only while they are in it.
    root = getDoc(doc(db, "users", uid, "avatars", avatarId)).then((row) => {
      const folderId = String(row.data()?.folderId || "");
      if (!folderId) throw new Error("This avatar's folder was not found.");
      return `folders/${folderId}`;
    });
    found.set(key, root);
    root.catch(() => found.delete(key));
  }
  return root;
}
