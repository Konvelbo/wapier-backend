import { ENV } from '../../config/env';
import { Store } from '../db/store';

interface ClerkEmailEntry {
  id?: string;
  email_address?: string;
  verification?: { status?: string } | null;
}

interface ClerkUserApiResponse {
  id?: string;
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
  primary_email_address_id?: string | null;
  email_addresses?: ClerkEmailEntry[];
  unsafe_metadata?: Record<string, unknown>;
}

export interface VerifiedClerkIdentity {
  userId: string;
  email: string;
  name: string | null;
  activity: string | null;
  studyField: string | null;
  studyYear: string | null;
}

/**
 * Interroge l'API Clerk pour vérifier que le compte possède au moins une adresse e-mail
 * vérifiée (Google OAuth ou validation PIN e-mail). Renvoie null si non vérifié.
 */
export async function fetchVerifiedClerkIdentity(
  userId: string,
  requiredEmail?: string,
): Promise<VerifiedClerkIdentity | null> {
  if (!ENV.CLERK_SECRET_KEY) return null;
  const cleanId = (userId || '').trim();
  if (!cleanId.startsWith('user_')) return null;

  const res = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(cleanId)}`, {
    headers: {
      Authorization: `Bearer ${ENV.CLERK_SECRET_KEY}`,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) return null;

  const data = (await res.json()) as ClerkUserApiResponse;
  const emails = Array.isArray(data?.email_addresses) ? data.email_addresses : [];
  const verifiedEmails = emails.filter(
    (entry) =>
      typeof entry.email_address === 'string' &&
      entry.email_address.trim().length > 0 &&
      entry.verification?.status === 'verified',
  );

  if (verifiedEmails.length === 0) {
    return null;
  }

  let chosen: ClerkEmailEntry | undefined;
  if (requiredEmail) {
    const target = requiredEmail.trim().toLowerCase();
    chosen = verifiedEmails.find((e) => e.email_address!.trim().toLowerCase() === target);
    if (!chosen) return null;
  } else {
    chosen =
      verifiedEmails.find((e) => e.id && e.id === data.primary_email_address_id) ||
      verifiedEmails[0];
  }

  const email = chosen.email_address!.trim().toLowerCase();
  const fullName = [data.first_name, data.last_name]
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join(' ')
    .trim();
  const name = fullName || (typeof data.username === 'string' && data.username.trim()) || null;

  const meta = data.unsafe_metadata || {};
  const activity =
    typeof meta.activity === 'string' && meta.activity.trim() ? meta.activity.trim() : null;
  const studyField =
    typeof meta.studyField === 'string' && meta.studyField.trim() ? meta.studyField.trim() : null;
  const studyYear =
    typeof meta.studyYear === 'string' && meta.studyYear.trim() ? meta.studyYear.trim() : null;

  return {
    userId: cleanId,
    email,
    name,
    activity,
    studyField,
    studyYear,
  };
}

const inflightSyncs = new Map<string, Promise<VerifiedClerkIdentity | null>>();

/**
 * Synchronise immédiatement un utilisateur vérifié Clerk (ex. connexion Google ou
 * compte recréé après suppression dans D1) dans la table Cloudflare D1 `wapier_users`.
 * Respecte strictement la règle : aucune écriture tant que l'e-mail n'est pas vérifié.
 */
export async function syncVerifiedClerkUserToD1(
  userId: string,
  options: { forceD1Write?: boolean } = {},
): Promise<VerifiedClerkIdentity | null> {
  if (!options.forceD1Write && Store.hasKnownUser(userId)) {
    return null;
  }

  const existingPromise = inflightSyncs.get(userId);
  if (existingPromise) return existingPromise;

  const task = (async () => {
    try {
      const identity = await fetchVerifiedClerkIdentity(userId);
      if (!identity) return null;

      await Store.upsertVerifiedOAuthUser(identity.userId, {
        email: identity.email,
        name: identity.name,
        activity: identity.activity,
        studyField: identity.studyField,
        studyYear: identity.studyYear,
      });

      return identity;
    } catch (err) {
      console.warn(
        `[Auth/ClerkSync] Impossible de synchroniser ${userId} dans D1 :`,
        (err as Error).message,
      );
      return null;
    } finally {
      inflightSyncs.delete(userId);
    }
  })();

  inflightSyncs.set(userId, task);
  return task;
}
