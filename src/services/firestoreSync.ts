import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import { type User } from 'firebase/auth';
import { auth, db, handleFirestoreError, OperationType } from './firebaseClient';
import type {
  AnalysisEngineType,
  DeletedDuplicateEntry,
  DeletedTombstoneEntry,
  DriveFolderItem,
  FileAnalysisStatus,
  LinkedRepositoryConfig,
  OrganizedFile,
} from '../types/organizer';

export const PRIMARY_REPO_ID = 'primary-drive-repo';

export function toSafeFirestoreId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned || `id_${Date.now()}`;
}

function clampStr(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.slice(0, maxLen);
}

function clampStrArray(val: unknown, maxItems: number, maxItemLen = 500): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxItemLen));
}

function timestampToIso(val: unknown): string {
  if (val && typeof (val as Timestamp).toDate === 'function') {
    return (val as Timestamp).toDate().toISOString();
  }
  if (typeof val === 'string') return val;
  return new Date().toISOString();
}

export async function syncPrivateUserProfile(user: User): Promise<void> {
  const path = `users/${user.uid}/private/info`;
  const ref = doc(db, 'users', user.uid, 'private', 'info');
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email: clampStr(user.email ?? '', 320),
        displayName: clampStr(user.displayName ?? '', 200),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        email: clampStr(user.email ?? '', 320),
        displayName: clampStr(user.displayName ?? '', 200),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export function subscribeToPrimaryRepository(
  uid: string | null,
  onRepo: (repo: LinkedRepositoryConfig | null) => void
): () => void {
  const colPath = 'repositories';
  // Prefer primary-drive-repo if readable, or query public repos + user-owned repos
  const publicQuery = query(
    collection(db, colPath),
    where('isPublic', '==', true),
    limit(10)
  );

  let latestPublic: LinkedRepositoryConfig | null = null;
  let latestOwned: LinkedRepositoryConfig | null = null;

  const emitBest = () => {
    onRepo(latestOwned || latestPublic || null);
  };

  const unsubPublic = onSnapshot(
    publicQuery,
    (snap) => {
      const primaryDoc = snap.docs.find((d) => d.id === PRIMARY_REPO_ID) || snap.docs[0];
      if (primaryDoc) {
        const d = primaryDoc.data();
        latestPublic = {
          id: primaryDoc.id,
          driveFolderId: String(d.driveFolderId || ''),
          driveFolderName: String(d.driveFolderName || ''),
          driveFolderUrl: typeof d.driveFolderUrl === 'string' ? d.driveFolderUrl : '',
          isPublic: Boolean(d.isPublic),
          ownerUid: String(d.ownerUid || ''),
          driveChangeToken: typeof d.driveChangeToken === 'string' ? d.driveChangeToken : '',
          githubOwner: typeof d.githubOwner === 'string' ? d.githubOwner : '',
          githubRepo: typeof d.githubRepo === 'string' ? d.githubRepo : '',
          githubWorkflow: typeof d.githubWorkflow === 'string' ? d.githubWorkflow : '',
          lastSyncedAt: typeof d.lastSyncedAt === 'string' ? d.lastSyncedAt : '',
        };
      } else {
        latestPublic = null;
      }
      emitBest();
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, colPath);
    }
  );

  let unsubOwned: (() => void) | null = null;
  if (uid) {
    const ownedQuery = query(
      collection(db, colPath),
      where('ownerUid', '==', uid),
      limit(10)
    );
    unsubOwned = onSnapshot(
      ownedQuery,
      (snap) => {
        const primaryDoc = snap.docs.find((d) => d.id === PRIMARY_REPO_ID) || snap.docs[0];
        if (primaryDoc) {
          const d = primaryDoc.data();
          latestOwned = {
            id: primaryDoc.id,
            driveFolderId: String(d.driveFolderId || ''),
            driveFolderName: String(d.driveFolderName || ''),
            driveFolderUrl: typeof d.driveFolderUrl === 'string' ? d.driveFolderUrl : '',
            isPublic: Boolean(d.isPublic),
            ownerUid: String(d.ownerUid || ''),
            driveChangeToken: typeof d.driveChangeToken === 'string' ? d.driveChangeToken : '',
            githubOwner: typeof d.githubOwner === 'string' ? d.githubOwner : '',
            githubRepo: typeof d.githubRepo === 'string' ? d.githubRepo : '',
            githubWorkflow: typeof d.githubWorkflow === 'string' ? d.githubWorkflow : '',
            lastSyncedAt: typeof d.lastSyncedAt === 'string' ? d.lastSyncedAt : '',
          };
        } else {
          latestOwned = null;
        }
        emitBest();
      },
      (err) => {
        handleFirestoreError(err, OperationType.LIST, colPath);
      }
    );
  }

  return () => {
    unsubPublic();
    if (unsubOwned) unsubOwned();
  };
}

export function subscribeToRepositoryWorkspace(
  repoId: string,
  callbacks: {
    onFolders: (folders: DriveFolderItem[]) => void;
    onFiles: (files: OrganizedFile[]) => void;
    onDuplicates: (dups: DeletedDuplicateEntry[]) => void;
    onTombstones: (tombstones: DeletedTombstoneEntry[]) => void;
  }
): () => void {
  const foldersPath = `repositories/${repoId}/folders`;
  const filesPath = `repositories/${repoId}/files`;
  const dupsPath = `repositories/${repoId}/deletedDuplicates`;
  const tombstonesPath = `repositories/${repoId}/deletedTombstones`;

  const unsubFolders = onSnapshot(
    query(collection(db, foldersPath), limit(250)),
    (snap) => {
      const list: DriveFolderItem[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          driveFolderId: String(data.driveFolderId || d.id),
          name: String(data.name || ''),
          parentDriveId: typeof data.parentDriveId === 'string' ? data.parentDriveId : '',
        };
      });
      list.sort((a, b) => a.name.localeCompare(b.name, 'ar'));
      callbacks.onFolders(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, foldersPath)
  );

  const unsubFiles = onSnapshot(
    query(collection(db, filesPath), limit(500)),
    (snap) => {
      const list: OrganizedFile[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          driveFileId: String(data.driveFileId || d.id),
          originalName: String(data.originalName || ''),
          finalName: String(data.finalName || ''),
          folderId: typeof data.folderId === 'string' ? data.folderId : '',
          folderName: String(data.folderName || 'ملفات درايف'),
          sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : 0,
          mimeType: String(data.mimeType || 'application/octet-stream'),
          sha256: typeof data.sha256 === 'string' ? data.sha256 : '',
          md5Checksum: typeof data.md5Checksum === 'string' ? data.md5Checksum : '',
          driveModifiedTime:
            typeof data.driveModifiedTime === 'string' ? data.driveModifiedTime : '',
          namingStatus:
            data.namingStatus === 'renamed_after_review'
              ? 'renamed_after_review'
              : 'kept_original_name',
          summary: typeof data.summary === 'string' ? data.summary : '',
          classificationReason:
            typeof data.classificationReason === 'string' ? data.classificationReason : '',
          aiSummary: typeof data.aiSummary === 'string' ? data.aiSummary : '',
          extractedTitle: typeof data.extractedTitle === 'string' ? data.extractedTitle : '',
          searchableExcerpt:
            typeof data.searchableExcerpt === 'string' ? data.searchableExcerpt : '',
          keyIdeas: Array.isArray(data.keyIdeas) ? data.keyIdeas.map(String) : [],
          keywords: Array.isArray(data.keywords) ? data.keywords.map(String) : [],
          folderComparison:
            typeof data.folderComparison === 'string' ? data.folderComparison : '',
          pageCount: typeof data.pageCount === 'number' ? data.pageCount : 0,
          pagesRead: typeof data.pagesRead === 'number' ? data.pagesRead : 0,
          analysisStatus: (data.analysisStatus as FileAnalysisStatus) || 'queued',
          analysisProgress:
            typeof data.analysisProgress === 'number' ? data.analysisProgress : 0,
          analysisStage: typeof data.analysisStage === 'string' ? data.analysisStage : '',
          analysisEngine: (data.analysisEngine as AnalysisEngineType) || 'local',
          addedAt: timestampToIso(data.createdAt),
          batchId: 'drive-sync',
          ownerUid: typeof data.ownerUid === 'string' ? data.ownerUid : '',
        };
      });
      callbacks.onFiles(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, filesPath)
  );

  const unsubDups = onSnapshot(
    query(collection(db, dupsPath), limit(150)),
    (snap) => {
      const list: DeletedDuplicateEntry[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          originalName: String(data.originalName || ''),
          sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : 0,
          sha256: typeof data.sha256 === 'string' ? data.sha256 : '',
          matchedFileId: String(data.matchedFileId || ''),
          matchedFileName: String(data.matchedFileName || ''),
          matchedFolderName: String(data.matchedFolderName || ''),
          duplicateType:
            data.duplicateType === 'content_duplicate' ? 'content_duplicate' : 'exact_hash',
          reason: String(data.reason || ''),
          detectedAt: timestampToIso(data.createdAt),
          batchId: 'drive-sync',
        };
      });
      callbacks.onDuplicates(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, dupsPath)
  );

  const unsubTombstones = onSnapshot(
    query(collection(db, tombstonesPath), limit(500)),
    (snap) => {
      const list: DeletedTombstoneEntry[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          driveFileId: String(data.driveFileId || d.id),
          finalName: String(data.finalName || ''),
        };
      });
      callbacks.onTombstones(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, tombstonesPath)
  );

  return () => {
    unsubFolders();
    unsubFiles();
    unsubDups();
    unsubTombstones();
  };
}

export async function saveLinkedRepositoryInFirestore(params: {
  repoId?: string;
  driveFolderId: string;
  driveFolderName: string;
  driveFolderUrl?: string;
  isPublic: boolean;
  driveChangeToken?: string;
  githubOwner?: string;
  githubRepo?: string;
  githubWorkflow?: string;
  lastSyncedAt?: string;
}): Promise<string> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('يجب تسجيل الدخول بحساب Google أولاً.');

  const repoId = toSafeFirestoreId(params.repoId || PRIMARY_REPO_ID);
  const path = `repositories/${repoId}`;
  const ref = doc(db, 'repositories', repoId);

  try {
    const existingSnap = await getDoc(ref);
    if (!existingSnap.exists()) {
      await setDoc(ref, {
        driveFolderId: clampStr(params.driveFolderId, 256),
        driveFolderName: clampStr(params.driveFolderName, 256),
        driveFolderUrl: clampStr(params.driveFolderUrl || '', 512),
        isPublic: Boolean(params.isPublic),
        ownerUid: uid,
        driveChangeToken: clampStr(params.driveChangeToken || '', 256),
        githubOwner: clampStr(params.githubOwner || '', 128),
        githubRepo: clampStr(params.githubRepo || '', 128),
        githubWorkflow: clampStr(params.githubWorkflow || 'analyze-drive-books.yml', 128),
        lastSyncedAt: clampStr(params.lastSyncedAt || new Date().toISOString(), 64),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        driveFolderId: clampStr(params.driveFolderId, 256),
        driveFolderName: clampStr(params.driveFolderName, 256),
        driveFolderUrl: clampStr(params.driveFolderUrl || '', 512),
        isPublic: Boolean(params.isPublic),
        driveChangeToken: clampStr(params.driveChangeToken || '', 256),
        lastSyncedAt: clampStr(params.lastSyncedAt || new Date().toISOString(), 64),
        updatedAt: serverTimestamp(),
      });
    }
    return repoId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function updateRepositoryGitHubConfig(
  repoId: string,
  config: { githubOwner: string; githubRepo: string; githubWorkflow: string }
): Promise<void> {
  const path = `repositories/${repoId}`;
  try {
    await updateDoc(doc(db, 'repositories', repoId), {
      githubOwner: clampStr(config.githubOwner, 128),
      githubRepo: clampStr(config.githubRepo, 128),
      githubWorkflow: clampStr(config.githubWorkflow || 'analyze-drive-books.yml', 128),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateRepositorySyncCursor(
  repoId: string,
  driveChangeToken: string,
  lastSyncedAt: string,
  driveFolderName?: string
): Promise<void> {
  const path = `repositories/${repoId}`;
  try {
    const payload: Record<string, unknown> = {
      driveChangeToken: clampStr(driveChangeToken, 256),
      lastSyncedAt: clampStr(lastSyncedAt, 64),
      updatedAt: serverTimestamp(),
    };
    if (
      driveFolderName &&
      driveFolderName.trim() &&
      driveFolderName.trim() !== 'مستودع Google Drive'
    ) {
      payload.driveFolderName = clampStr(driveFolderName.trim(), 256);
    }
    await updateDoc(doc(db, 'repositories', repoId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function upsertFoldersInFirestore(
  repoId: string,
  folders: DriveFolderItem[]
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || folders.length === 0) return;

  const colPath = `repositories/${repoId}/folders`;
  try {
    const existingSnap = await getDocs(query(collection(db, colPath), limit(250)));
    const existingIds = new Set(existingSnap.docs.map((d) => d.id));

    for (let i = 0; i < folders.length; i += 350) {
      const slice = folders.slice(i, i + 350);
      const batch = writeBatch(db);
      for (const folder of slice) {
        const docId = toSafeFirestoreId(folder.driveFolderId || folder.id);
        const ref = doc(db, 'repositories', repoId, 'folders', docId);
        if (existingIds.has(docId)) {
          batch.update(ref, {
            name: clampStr(folder.name, 256) || 'مجلد',
            parentDriveId: clampStr(folder.parentDriveId || '', 256),
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(ref, {
            driveFolderId: clampStr(folder.driveFolderId || docId, 256),
            name: clampStr(folder.name, 256) || 'مجلد',
            parentDriveId: clampStr(folder.parentDriveId || '', 256),
            ownerUid: uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, colPath);
  }
}

export async function upsertFilesInFirestore(
  repoId: string,
  files: OrganizedFile[],
  existingFileIds?: Set<string>
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || files.length === 0) return;

  const colPath = `repositories/${repoId}/files`;
  try {
    let knownIds = existingFileIds;
    if (!knownIds) {
      const existingSnap = await getDocs(query(collection(db, colPath), limit(500)));
      knownIds = new Set(existingSnap.docs.map((d) => d.id));
    }

    for (let i = 0; i < files.length; i += 200) {
      const slice = files.slice(i, i + 200);
      const batch = writeBatch(db);
      for (const f of slice) {
        const docId = toSafeFirestoreId(f.driveFileId || f.id);
        const ref = doc(db, 'repositories', repoId, 'files', docId);

        const commonMutableFields = {
          originalName: clampStr(f.originalName || f.finalName, 512) || 'file',
          finalName: clampStr(f.finalName || f.originalName, 512) || 'file',
          folderId: clampStr(f.folderId || '', 256),
          folderName: clampStr(f.folderName || 'ملفات درايف', 256),
          mimeType: clampStr(f.mimeType || 'application/octet-stream', 256),
          sizeBytes: Math.max(0, Number(f.sizeBytes) || 0),
          sha256: clampStr(f.sha256 || '', 128),
          md5Checksum: clampStr(f.md5Checksum || '', 128),
          driveModifiedTime: clampStr(f.driveModifiedTime || '', 64),
          namingStatus:
            f.namingStatus === 'renamed_after_review'
              ? 'renamed_after_review'
              : 'kept_original_name',
          summary: clampStr(f.summary || '', 4000),
          classificationReason: clampStr(f.classificationReason || '', 2000),
          aiSummary: clampStr(f.aiSummary || '', 8000),
          extractedTitle: clampStr(f.extractedTitle || '', 512),
          searchableExcerpt: clampStr(f.searchableExcerpt || '', 35000),
          keyIdeas: clampStrArray(f.keyIdeas, 10, 480),
          keywords: clampStrArray(f.keywords, 30, 120),
          folderComparison: clampStr(f.folderComparison || '', 4000),
          pageCount: Math.max(0, Number(f.pageCount) || 0),
          pagesRead: Math.max(0, Number(f.pagesRead) || 0),
          analysisStatus: f.analysisStatus || 'queued',
          analysisProgress: Math.min(100, Math.max(0, Number(f.analysisProgress) || 0)),
          analysisStage: clampStr(f.analysisStage || '', 256),
          analysisEngine: f.analysisEngine === 'github_actions' ? 'github_actions' : 'local',
          updatedAt: serverTimestamp(),
        };

        if (knownIds.has(docId)) {
          batch.update(ref, commonMutableFields);
        } else {
          batch.set(ref, {
            ...commonMutableFields,
            driveFileId: clampStr(f.driveFileId || docId, 256),
            ownerUid: uid,
            createdAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, colPath);
  }
}

export async function updateFileRenameOrMoveInFirestore(
  repoId: string,
  fileId: string,
  updates: {
    finalName: string;
    folderId: string;
    folderName: string;
    namingStatus?: 'renamed_after_review' | 'kept_original_name';
  }
): Promise<void> {
  const safeId = toSafeFirestoreId(fileId);
  const path = `repositories/${repoId}/files/${safeId}`;
  try {
    await updateDoc(doc(db, 'repositories', repoId, 'files', safeId), {
      finalName: clampStr(updates.finalName, 512),
      folderId: clampStr(updates.folderId, 256),
      folderName: clampStr(updates.folderName, 256),
      namingStatus: updates.namingStatus || 'kept_original_name',
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function batchUpdateFileMetadataInFirestore(
  repoId: string,
  repairs: Array<{
    id: string;
    finalName: string;
    originalName: string;
    folderId: string;
    folderName: string;
    mimeType?: string;
    sizeBytes?: number;
    summary?: string;
    classificationReason?: string;
  }>
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || repairs.length === 0) return;

  const colPath = `repositories/${repoId}/files`;
  try {
    for (let i = 0; i < repairs.length; i += 250) {
      const slice = repairs.slice(i, i + 250);
      const batch = writeBatch(db);
      for (const item of slice) {
        const safeId = toSafeFirestoreId(item.id);
        const ref = doc(db, 'repositories', repoId, 'files', safeId);
        const payload: Record<string, unknown> = {
          originalName: clampStr(item.originalName || item.finalName, 512) || 'file',
          finalName: clampStr(item.finalName || item.originalName, 512) || 'file',
          folderId: clampStr(item.folderId || '', 256),
          folderName: clampStr(item.folderName || 'ملفات درايف', 256),
          updatedAt: serverTimestamp(),
        };
        if (item.mimeType) {
          payload.mimeType = clampStr(item.mimeType, 256);
        }
        if (typeof item.sizeBytes === 'number' && item.sizeBytes > 0) {
          payload.sizeBytes = Math.max(0, item.sizeBytes);
        }
        if (typeof item.summary === 'string' && item.summary.trim()) {
          payload.summary = clampStr(item.summary, 4000);
        }
        if (typeof item.classificationReason === 'string' && item.classificationReason.trim()) {
          payload.classificationReason = clampStr(item.classificationReason, 2000);
        }
        batch.update(ref, payload);
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, colPath);
  }
}

export async function updateFileAnalysisInFirestore(
  repoId: string,
  fileId: string,
  analysis: {
    summary: string;
    classificationReason?: string;
    aiSummary: string;
    extractedTitle: string;
    searchableExcerpt: string;
    keyIdeas: string[];
    keywords: string[];
    folderComparison: string;
    pageCount: number;
    pagesRead: number;
    sizeBytes?: number;
    analysisStatus: FileAnalysisStatus;
    analysisProgress: number;
    analysisStage: string;
    analysisEngine: AnalysisEngineType;
  }
): Promise<void> {
  const safeId = toSafeFirestoreId(fileId);
  const path = `repositories/${repoId}/files/${safeId}`;
  try {
    const payload: Record<string, unknown> = {
      summary: clampStr(analysis.summary, 4000),
      classificationReason: clampStr(analysis.classificationReason || '', 2000),
      aiSummary: clampStr(analysis.aiSummary, 8000),
      extractedTitle: clampStr(analysis.extractedTitle, 512),
      searchableExcerpt: clampStr(analysis.searchableExcerpt, 35000),
      keyIdeas: clampStrArray(analysis.keyIdeas, 10, 480),
      keywords: clampStrArray(analysis.keywords, 30, 120),
      folderComparison: clampStr(analysis.folderComparison, 4000),
      pageCount: Math.max(0, Number(analysis.pageCount) || 0),
      pagesRead: Math.max(0, Number(analysis.pagesRead) || 0),
      analysisStatus: analysis.analysisStatus,
      analysisProgress: Math.min(100, Math.max(0, Number(analysis.analysisProgress) || 0)),
      analysisStage: clampStr(analysis.analysisStage, 256),
      analysisEngine: analysis.analysisEngine,
      updatedAt: serverTimestamp(),
    };
    if (typeof analysis.sizeBytes === 'number' && analysis.sizeBytes > 0) {
      payload.sizeBytes = Math.max(0, analysis.sizeBytes);
    }
    await updateDoc(doc(db, 'repositories', repoId, 'files', safeId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function permanentlyDeleteFileInFirestore(
  repoId: string,
  fileId: string,
  driveFileId: string,
  finalName: string
): Promise<void> {
  const uid = auth.currentUser?.uid;
  const safeFileId = toSafeFirestoreId(fileId);
  const safeTombstoneId = toSafeFirestoreId(driveFileId || fileId);
  const path = `repositories/${repoId}/files/${safeFileId}`;

  try {
    const batch = writeBatch(db);
    if (uid) {
      const tombstoneRef = doc(
        db,
        'repositories',
        repoId,
        'deletedTombstones',
        safeTombstoneId
      );
      batch.set(tombstoneRef, {
        driveFileId: clampStr(driveFileId || safeFileId, 256),
        finalName: clampStr(finalName, 512) || 'deleted-file',
        ownerUid: uid,
        createdAt: serverTimestamp(),
      });
    }
    const fileRef = doc(db, 'repositories', repoId, 'files', safeFileId);
    batch.delete(fileRef);
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function recordDeletedDuplicateInFirestore(
  repoId: string,
  dup: DeletedDuplicateEntry
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) return;
  const safeId = toSafeFirestoreId(dup.id);
  const path = `repositories/${repoId}/deletedDuplicates/${safeId}`;
  try {
    await setDoc(doc(db, 'repositories', repoId, 'deletedDuplicates', safeId), {
      originalName: clampStr(dup.originalName, 512) || 'duplicate',
      sizeBytes: Math.max(0, Number(dup.sizeBytes) || 0),
      sha256: clampStr(dup.sha256 || '', 128),
      matchedFileId: clampStr(dup.matchedFileId, 256) || 'unknown',
      matchedFileName: clampStr(dup.matchedFileName, 512) || 'existing',
      matchedFolderName: clampStr(dup.matchedFolderName, 256) || 'folder',
      duplicateType:
        dup.duplicateType === 'content_duplicate' ? 'content_duplicate' : 'exact_hash',
      reason: clampStr(dup.reason, 2000) || 'ملف مكرر',
      ownerUid: uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function clearRepositoryDataInFirestore(
  repoId: string,
  folderIds: string[],
  fileIds: string[]
): Promise<void> {
  try {
    for (let i = 0; i < fileIds.length; i += 350) {
      const batch = writeBatch(db);
      for (const id of fileIds.slice(i, i + 350)) {
        batch.delete(doc(db, 'repositories', repoId, 'files', toSafeFirestoreId(id)));
      }
      await batch.commit();
    }
    for (let i = 0; i < folderIds.length; i += 350) {
      const batch = writeBatch(db);
      for (const id of folderIds.slice(i, i + 350)) {
        batch.delete(doc(db, 'repositories', repoId, 'folders', toSafeFirestoreId(id)));
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `repositories/${repoId}`);
  }
}

export async function deleteSingleFolderInFirestore(
  repoId: string,
  folderId: string
): Promise<void> {
  const safeId = toSafeFirestoreId(folderId);
  try {
    await deleteDoc(doc(db, 'repositories', repoId, 'folders', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `repositories/${repoId}/folders/${safeId}`);
  }
}
