import * as SecureStore from 'expo-secure-store';
import { db } from '../lib/database';
import { hashPin } from './authService';

const SESSION_USER_KEY = 'pos.session.user';
const ACCESS_KEY_KEY = 'pos.session.access_key';
const DEFAULT_OFFLINE_PIN = '000000';

export type AuthenticatedUser = {
  id: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  accessKey: string;
  isActive: boolean;
  isTrial: boolean;
  trialEndsAt?: string | null;
  lastLoginAt?: string | null;
  roleId?: number;
};

type UserRecord = Awaited<ReturnType<typeof db.getUserById>>;

async function ensureLocalSeedUser() {
  const existingUsers = await db.listUsers();
  if (existingUsers.length > 0) {
    return;
  }

  const roles = await db.ensureDefaultRoles();
  const ownerRoleId = roles.find((role) => role.name === 'manager')?.id ?? roles[0]?.id ?? 1;
  const pinHash = await hashPin(DEFAULT_OFFLINE_PIN);

  const userId = await db.createUser({
    name: 'Offline Owner',
    email: undefined,
    phone: undefined,
    pinHash,
    biometricEnabled: false,
    roleId: ownerRoleId,
  });

  console.log('[keyAuthService] Created default offline owner account with PIN 000000 (change it in Settings)');
  const now = new Date().toISOString();
  await db.updateUser(userId, { lastLoginAt: now });
}

const parseUserId = (raw: string | number | undefined): number | null => {
  if (raw === undefined) {
    return null;
  }
  const candidate = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(candidate) ? candidate : null;
};

const buildAuthenticatedUser = (user: NonNullable<UserRecord>, accessKey: string | null): AuthenticatedUser => ({
  id: String(user.id),
  name: user.name,
  email: user.email ?? null,
  phone: user.phone ?? null,
  accessKey: accessKey ?? '',
  isActive: Boolean(user.isActive),
  isTrial: false,
  trialEndsAt: null,
  lastLoginAt: user.lastLoginAt ?? null,
  roleId: user.roleId,
});

/**
 * Authenticate user with a locally-stored PIN (no network calls).
 */
export async function authenticateWithAccessKey(accessKey: string): Promise<AuthenticatedUser | null> {
  console.log('[keyAuthService] Starting offline authentication with access key:', accessKey);

  const trimmed = accessKey.trim();
  if (!/^\d{6}$/.test(trimmed)) {
    console.log('[keyAuthService] Invalid key format - must be 6 digits');
    return null;
  }

  await ensureLocalSeedUser();

  const pinHash = await hashPin(trimmed);
  const user = await db.getUserByPinHash(pinHash);

  if (!user) {
    console.log('[keyAuthService] No matching local user for provided PIN');
    return null;
  }

  if (!user.isActive) {
    console.log('[keyAuthService] User is inactive');
    return null;
  }

  const now = new Date().toISOString();
  await db.updateUser(user.id, { lastLoginAt: now });

  const authenticatedUser = buildAuthenticatedUser(user, trimmed);
  await persistSession(authenticatedUser);

  return authenticatedUser;
}

/**
 * Get persisted session from secure storage and validate against local DB.
 */
export async function getPersistedSession(): Promise<AuthenticatedUser | null> {
  try {
    const userJson = await SecureStore.getItemAsync(SESSION_USER_KEY);
    if (!userJson) {
      return null;
    }

    const storedUser = JSON.parse(userJson) as AuthenticatedUser;
    const storedAccessKey = await SecureStore.getItemAsync(ACCESS_KEY_KEY);

    const userId = parseUserId(storedUser.id);
    if (userId === null) {
      await clearPersistedSession();
      return null;
    }

    const dbUser = await db.getUserById(userId);
    if (dbUser && dbUser.isActive) {
      const authenticatedUser = buildAuthenticatedUser(dbUser, storedAccessKey ?? storedUser.accessKey);
      await persistSession(authenticatedUser);
      return authenticatedUser;
    }

    // Fallback to stored session if DB entry is missing/inactive (offline-first)
    return storedUser;
  } catch (error) {
    console.error('[keyAuthService] Error getting persisted session:', error);
    return null;
  }
}

/**
 * Persist session to secure storage
 */
export async function persistSession(user: AuthenticatedUser): Promise<void> {
  await SecureStore.setItemAsync(SESSION_USER_KEY, JSON.stringify(user));
  await SecureStore.setItemAsync(ACCESS_KEY_KEY, user.accessKey);
}

/**
 * Clear persisted session
 */
export async function clearPersistedSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_USER_KEY);
  await SecureStore.deleteItemAsync(ACCESS_KEY_KEY);
}

/**
 * Recreate session for biometric authentication using local DB only.
 */
export async function recreateSessionForUser(userId: string): Promise<AuthenticatedUser | null> {
  console.log('[keyAuthService] Recreating session for user ID:', userId);

  const parsedId = parseUserId(userId);
  if (parsedId === null) {
    return null;
  }

  await ensureLocalSeedUser();
  const user = await db.getUserById(parsedId);
  if (!user || !user.isActive) {
    return null;
  }

  const storedAccessKey = await SecureStore.getItemAsync(ACCESS_KEY_KEY);
  const authenticatedUser = buildAuthenticatedUser(user, storedAccessKey ?? DEFAULT_OFFLINE_PIN);

  await persistSession(authenticatedUser);
  return authenticatedUser;
}

/**
 * Logout user
 */
export async function logout(): Promise<void> {
  await clearPersistedSession();
}

/**
 * Check if user is authenticated
 */
export async function isAuthenticated(): Promise<boolean> {
  const session = await getPersistedSession();
  return session !== null;
}

/**
 * Validate access key format
 */
export function validateAccessKeyFormat(key: string): boolean {
  return /^\d{6}$/.test(key.trim());
}

/**
 * Ensure the current user still exists locally and is active.
 */
export async function checkUserStatus(): Promise<AuthenticatedUser | null> {
  try {
    const session = await getPersistedSession();
    if (!session) {
      return null;
    }

    const userId = parseUserId(session.id);
    if (userId === null) {
      await clearPersistedSession();
      return null;
    }

    const dbUser = await db.getUserById(userId);
    if (dbUser && dbUser.isActive) {
      const accessKey = (await SecureStore.getItemAsync(ACCESS_KEY_KEY)) ?? session.accessKey;
      const authenticatedUser = buildAuthenticatedUser(dbUser, accessKey);
      await persistSession(authenticatedUser);
      return authenticatedUser;
    }

    // If local record missing/inactive, keep existing session to avoid forced logout
    return session;
  } catch (error) {
    console.error('[keyAuthService] Error checking user status:', error);
    return null;
  }
}
