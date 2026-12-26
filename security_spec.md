# Security Specification — ProfileCheck Firestore Radar Index

## Data Invariants
1. Every document under `/users/{userId}`, `/users/{userId}/radar_meta/{metaId}`, and `/users/{userId}/radar_entries/{token}` belongs strictly to the verified authenticated user matching `userId` (`request.auth.uid == userId` and `request.auth.token.email_verified == true`).
2. Child documents (`radar_meta` and `radar_entries`) require the parent `/users/{userId}` document to exist (Master Gate).
3. `ownerId` is immutable after creation and must always equal `request.auth.uid`.
4. `radar_entries/{token}` enforces `incoming().token == token`, strict `hasAll`/`hasOnly` keys, bounded string sizes, date regex guards (`YYYY-MM-DD`), bounded arrays (`<= 60`), and `updatedAt == request.time`.
5. No blanket reads, no unverified email access, no PII stored in shared collections, and no client-delegated `allow list` queries.

## Adversarial Payloads ("Dirty Dozen")
1. Unauthenticated read/write to `/users/u1/radar_entries/59109` -> DENIED.
2. Authenticated user `u2` reading `/users/u1/radar_entries/59109` -> DENIED.
3. Authenticated user `u1` with `email_verified: false` creating `/users/u1` -> DENIED.
4. Spoofed `ownerId: "u2"` inside `/users/u1/radar_entries/59109` -> DENIED.
5. Ghost shadow field `isAdmin: true` in `radar_entries` create -> DENIED (`hasOnly`).
6. Oversized document ID (`token` length > 128 or containing `$` / spaces) -> DENIED (`isValidId`).
7. Mismatched `token` field vs path `{token}` (`path: 59109, data.token: "58893"`) -> DENIED.
8. Client-forged `updatedAt` timestamp (not `request.time`) -> DENIED.
9. Oversized `activeNakedPocs` array (> 60 items) or invalid element type `[123]` -> DENIED.
10. Invalid `latestSessionDate` format (`"not-a-date"`) or `latestClose: -10` -> DENIED.
11. Orphaned `radar_entries` create when parent `/users/u1` does not exist -> DENIED (`exists` Master Gate).
12. Update attempting to mutate `ownerId` or `token` on an existing `radar_entries` doc -> DENIED.
