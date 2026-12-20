/** Persistent contributor profiles and access decisions. */
import { del, list } from '@vercel/blob';
import { getAppDataFile } from '../storage/data-directory.js';
import { isBlobStorageConfigured, readPersistentJson, writePersistentJson } from '../storage/persistent-json.js';

export type ContributorAccessStatus = 'pending' | 'active' | 'blocked';

export interface ContributorProfile {
  id: string;
  githubId?: string;
  login: string;
  name?: string;
  avatarUrl: string;
  profileUrl: string;
  accessStatus: ContributorAccessStatus;
  ownerApproved?: boolean;
  contributionCount: number;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string;
}

const CONTRIBUTOR_ID = /^(?:github_\d+|google_[a-f0-9]{64})$/u;

const dataFile = () => getAppDataFile('contributors.json');
const accessFile = (id: string) => getAppDataFile('contributor-access', `${id}.json`);
let profiles: ContributorProfile[] = [];
let initialized = false;
let initPromise: Promise<void> | null = null;
let pendingSave: Promise<void> = Promise.resolve();

function isProfile(value: unknown): value is ContributorProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const profile = value as Partial<ContributorProfile>;
  return typeof profile.id === 'string' && CONTRIBUTOR_ID.test(profile.id) &&
    (profile.id.startsWith('google_') ? profile.githubId === undefined : profile.id === `github_${profile.githubId}`) &&
    typeof profile.login === 'string' && typeof profile.avatarUrl === 'string' &&
    typeof profile.profileUrl === 'string' && ['pending', 'active', 'blocked'].includes(String(profile.accessStatus)) &&
    Number.isInteger(profile.contributionCount) && typeof profile.createdAt === 'string' &&
    typeof profile.updatedAt === 'string' && typeof profile.lastLoginAt === 'string';
}

function isAccessRecord(value: unknown): value is { status: ContributorAccessStatus; updatedAt: string; ownerApproved?: boolean } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const access = value as { status?: unknown; updatedAt?: unknown };
  return ['pending', 'active', 'blocked'].includes(String(access.status)) && typeof access.updatedAt === 'string';
}

function persist(changed: ContributorProfile): void {
  const changedProfile = { ...changed };
  const snapshot = profiles.map((profile) => ({ ...profile }));
  pendingSave = pendingSave.catch(() => undefined).then(async () => {
    if (!isBlobStorageConfigured()) {
      await writePersistentJson('app-data/contributors.json', dataFile(), snapshot);
      return;
    }
    // A separate object per identity avoids concurrent sign-ins
    // overwriting another contributor's entire account collection.
    await writePersistentJson(
      `app-data/contributors/${changedProfile.id}.json`,
      getAppDataFile('contributors', `${changedProfile.id}.json`),
      changedProfile
    );
  });
}

export async function initializeContributors(): Promise<void> {
  if (initialized) return;
  if (!initPromise) {
    initPromise = (async () => {
      if (!isBlobStorageConfigured()) {
        const stored = await readPersistentJson<unknown>('app-data/contributors.json', dataFile());
        if (stored !== null && (!Array.isArray(stored) || !stored.every(isProfile))) {
          throw new Error('Contributor profile storage is invalid. Fix it before accepting sign-ins.');
        }
        profiles = (stored ?? []) as ContributorProfile[];
      } else {
        const legacy = await readPersistentJson<unknown>('app-data/contributors.json', dataFile());
        if (legacy !== null && (!Array.isArray(legacy) || !legacy.every(isProfile))) {
          throw new Error('Legacy contributor storage is invalid. Fix it before accepting sign-ins.');
        }
        const storedProfiles = new Map<string, ContributorProfile>();
        let cursor: string | undefined;
        let hasMore = true;
        while (hasMore) {
          const page = await list({ prefix: 'app-data/contributors/', limit: 1000, cursor });
          const profileBlobs = page.blobs.filter((blob) => blob.pathname.endsWith('.json'));
          const records = await Promise.all(profileBlobs.map(async (blob) => {
            const id = blob.pathname.slice('app-data/contributors/'.length, -'.json'.length);
            if (!CONTRIBUTOR_ID.test(id)) return null;
            return readPersistentJson<unknown>(blob.pathname, getAppDataFile('contributors', `${id}.json`));
          }));
          for (const record of records) {
            if (record !== null) {
              if (!isProfile(record)) throw new Error('A stored contributor profile is invalid.');
              storedProfiles.set(record.id, record);
            }
          }
          hasMore = page.hasMore;
          cursor = page.cursor;
        }
        for (const profile of (legacy ?? []) as ContributorProfile[]) {
          if (!storedProfiles.has(profile.id)) storedProfiles.set(profile.id, profile);
        }
        profiles = [...storedProfiles.values()].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
        if (legacy !== null) {
          await Promise.all([...storedProfiles.values()].map((profile) => writePersistentJson(
            `app-data/contributors/${profile.id}.json`,
            getAppDataFile('contributors', `${profile.id}.json`),
            profile
          )));
          await del('app-data/contributors.json');
        }
      }
      initialized = true;
    })().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  await initPromise;
}

function cacheProfile(profile: ContributorProfile): void {
  const index = profiles.findIndex((candidate) => candidate.id === profile.id);
  if (index === -1) profiles.push(profile);
  else profiles[index] = profile;
}

export async function getContributorById(id: string): Promise<ContributorProfile | undefined> {
  if (!CONTRIBUTOR_ID.test(id)) return undefined;
  if (!isBlobStorageConfigured()) {
    const profile = profiles.find((candidate) => candidate.id === id);
    if (!profile) return undefined;
    return { ...profile };
  }
  const stored = await readPersistentJson<unknown>(
    `app-data/contributors/${id}.json`,
    getAppDataFile('contributors', `${id}.json`)
  );
  if (stored === null) {
    profiles = profiles.filter((profile) => profile.id !== id);
    return undefined;
  }
  if (!isProfile(stored)) throw new Error('A stored contributor profile is invalid.');
  const storedAccess = await readPersistentJson<unknown>(
    `app-data/contributor-access/${id}.json`, accessFile(id)
  );
  if (storedAccess !== null && !isAccessRecord(storedAccess)) {
    throw new Error('A stored contributor access record is invalid.');
  }
  const accessStatus = isAccessRecord(storedAccess) ? storedAccess.status : stored.accessStatus;
  const profile = { ...stored, accessStatus, ownerApproved: isAccessRecord(storedAccess)
    ? storedAccess.ownerApproved === true : stored.ownerApproved };
  cacheProfile(profile);
  return { ...profile };
}

export async function upsertGitHubContributor(input: {
  githubId: string;
  login: string;
  name?: string;
  avatarUrl: string;
  profileUrl: string;
}): Promise<ContributorProfile> {
  return upsertContributor({ ...input, id: `github_${input.githubId}` });
}

export async function upsertContributor(input: Pick<ContributorProfile, 'id' | 'githubId' | 'login' | 'name' | 'avatarUrl' | 'profileUrl'>): Promise<ContributorProfile> {
  const now = new Date().toISOString();
  const existing = await getContributorById(input.id);
  const profile: ContributorProfile = {
    ...input,
    name: input.name || undefined,
    accessStatus: existing?.accessStatus ?? 'pending',
    ownerApproved: existing?.ownerApproved === true,
    contributionCount: existing?.contributionCount ?? 0,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastLoginAt: now,
  };
  cacheProfile(profile);
  persist(profile);
  return { ...profile };
}

export async function listContributors(): Promise<ContributorProfile[]> {
  if (isBlobStorageConfigured()) {
    let cursor: string | undefined;
    let hasMore = true;
    while (hasMore) {
      const page = await list({ prefix: 'app-data/contributors/', limit: 1000, cursor });
        const records = await Promise.all(page.blobs.filter((blob) => blob.pathname.endsWith('.json')).map(async (blob) => {
        const id = blob.pathname.slice('app-data/contributors/'.length, -'.json'.length);
        if (!CONTRIBUTOR_ID.test(id)) return null;
        return readPersistentJson<unknown>(blob.pathname, getAppDataFile('contributors', `${id}.json`));
      }));
      for (const record of records) {
        if (record !== null) {
          if (!isProfile(record)) throw new Error('A stored contributor profile is invalid.');
          const access = await readPersistentJson<unknown>(`app-data/contributor-access/${record.id}.json`, accessFile(record.id));
          if (access !== null && !isAccessRecord(access)) throw new Error('A stored contributor access record is invalid.');
          const accessStatus = isAccessRecord(access) ? access.status : record.accessStatus;
          cacheProfile({ ...record, accessStatus, ownerApproved: isAccessRecord(access)
            ? access.ownerApproved === true : record.ownerApproved });
        }
      }
      hasMore = page.hasMore;
      cursor = page.cursor;
    }
  }
  return profiles.map((profile) => ({ ...profile }));
}

export async function updateContributorAccess(id: string, status: ContributorAccessStatus): Promise<ContributorProfile | undefined> {
  const profile = await getContributorById(id);
  if (!profile) return undefined;
  profile.accessStatus = status;
  profile.ownerApproved = status === 'active';
  profile.updatedAt = new Date().toISOString();
  cacheProfile(profile);
  if (isBlobStorageConfigured()) {
    pendingSave = pendingSave.catch(() => undefined).then(() => writePersistentJson(
      `app-data/contributor-access/${profile.id}.json`,
      accessFile(profile.id),
      { status, ownerApproved: status === 'active', updatedAt: profile.updatedAt }
    ));
  } else {
    persist(profile);
  }
  return { ...profile };
}

export function recordContributorSubmission(id: string): void {
  const profile = profiles.find((candidate) => candidate.id === id);
  if (!profile) return;
  profile.contributionCount += 1;
  profile.updatedAt = new Date().toISOString();
  persist(profile);
}

export async function flushContributors(): Promise<void> {
  await pendingSave;
}
