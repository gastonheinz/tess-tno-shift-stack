# Security Specification — Observatorio TNO Firestore Rules

## 1. Data Invariants
1. Every `/campaigns/{campaignId}` document belongs exclusively to a single verified user (`ownerId == request.auth.uid`, `campaignId == request.auth.uid`).
2. Every `/campaigns/{campaignId}/scannedTiles/{tileKey}` and `/campaigns/{campaignId}/candidates/{candidateId}` document MUST reference an existing parent `/campaigns/{campaignId}` owned by `request.auth.uid` (Master Gate).
3. `ownerId`, `campaignId`, `tileKey`, and `createdAt` are strictly immutable after creation; timestamps MUST equal `request.time`.
4. Candidate terminal states (`verified` or `false_positive`) lock further status/note mutations once finalized (preventing accidental overwrite of verified discoveries).
5. All string fields enforce explicit `.size()` ceilings matching `firebase-blueprint.json`; no shadow fields are permitted (`hasAll` + `hasOnly`).

## 2. The "Dirty Dozen" Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Unauthenticated read** of `/campaigns/{uid}` or subcollections.
2. **Unverified email write**: authenticated user with `email_verified: false` creating a campaign.
3. **Identity spoofing**: creating `/campaigns/{uid}` with `ownerId: "victim_uid"`.
4. **Cross-user read/list**: user B listing `/campaigns/{userA}/candidates`.
5. **Shadow field injection**: creating a `Candidate` with extra field `isOfficialPlanet: true`.
6. **Oversized string / DoW attack**: `Candidate.mpcReport` with 10,000 characters (`> 2000`).
7. **ID poisoning**: writing `/campaigns/{uid}/scannedTiles/../../evil` or 200-char ID.
8. **Orphaned subcollection write**: creating a `ScannedTile` under a non-existent `/campaigns/{missingId}`.
9. **Client timestamp forgery**: creating a `Campaign` with `createdAt` in 2099 instead of `request.time`.
10. **Immutable field tampering**: updating `Campaign.ownerId` or `Campaign.createdAt`.
11. **Terminal state bypass**: modifying a `Candidate` whose existing `status` is already `'verified'`.
12. **Value poisoning on whitelisted key**: updating `Candidate.status` to `12345` or `'invalid_state'`.
