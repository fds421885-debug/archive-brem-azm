# Security Specification & Threat Model

## 1. Data Invariants
1. A repository document (`/repositories/{repoId}`) must always bind `ownerUid` to `request.auth.uid` on creation and preserve `ownerUid` and `createdAt` immutably on update.
2. Every subcollection document (`folders`, `files`, `deletedDuplicates`, `deletedTombstones`, `members`) verifies parent repository existence and authorization via `get(/databases/$(database)/documents/repositories/$(repoId))`.
3. Every `DriveFile` preserves `driveFileId`, `ownerUid`, and `createdAt` immutably across rename, folder move, and analysis-summary updates.
4. No PII (`email`, `phone`) is stored in `/repositories/*` or its subcollections; user PII is isolated under `/users/{userId}/private/*` readable only by the owner or verified admin.
5. Every string field enforces strict `.size()` bounds and arrays (`keyIdeas`, `keywords`) enforce max length and first-element string checks.
6. All `create` and `update` timestamps strictly enforce `request.time` via `serverTimestamp()`.

## 2. Dirty Dozen Payloads (Must Return PERMISSION_DENIED)
1. Unauthenticated write to `/repositories/primary-repo`.
2. Creating a repository with `ownerUid` spoofed to another user's UID.
3. Injecting a 2KB oversized document ID into `/repositories/{repoId}`.
4. Shadow field injection (`{ isAdmin: true }`) on `/repositories/{repoId}` create or update.
5. Updating `ownerUid` or `createdAt` on an existing repository.
6. Updating a `DriveFile` with `driveFileId` changed or client-forged `updatedAt`.
7. Creating a `DriveFolder` under a non-existent `repoId`.
8. Reading `/users/{otherUid}/private/info` as a non-owner non-admin user.
9. Unverified email user attempting to create or delete a `DriveFile`.
10. Listing `/repositories` without public or ownership filter (blocked by `resource.data` check).
11. Injecting an oversized `keyIdeas` array (`> 10` items) or non-string first element into `DriveFile`.
12. Creating a `RepoMember` document to escalate own privileges on a private repository.
