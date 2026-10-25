# PR53 native validation: server-ACK recipient count (audit F16)

Scope: `src/Utils/native-group-recipient-count.ts`, `NativeGroupAckCountContext` in `src/Types/Message.ts`, `src/__tests__/Utils/native-group-recipient-count.test.ts` and the native section of `src/__tests__/Utils/group-receipt-aggregate.test.ts`. No producer was added: the ACK path still records `recipientCount: null` / `authoritative: false`, and nothing calls the builder automatically.

## Sources read

| Build | Root | Role |
| --- | --- | --- |
| Consumer 2.26.42.2 | `H:/BKP - SAMSUNG/Whatsapp - Descompilado/libwhatsapp_2.26.42.2/study/` | Newest build; the implementation follows it |
| Business 2.26.40.73 | `H:/BKP - SAMSUNG/Whatsapp - Descompilado/libwhatsapp_w4b_2.26.40.73/study/` | Audit report build, re-read directly |
| Consumer 2.26.36.72 | `C:/github/libwhatsapp_2.26.36.72/study/` (commit `921a6e908`) | Secondary cross-check |

Every file below was read directly; SHA-256 at the end. The hashes of Business `C12I.java`, `89B.smali` and `9oA.2.smali` equal the audit report's fingerprint table.

## Verified formula, consumer 2.26.42.2

Entry `C233411t.A0V` (`02_jadx/sources/X/C233411t.java:2712`); `R` is its `int` argument (`:2772`). A status-downgrade ACK leaves N untouched (`:2786`). N is assigned at `:2897` and stored as `recipient_count` (`:2959`). jadx restructures the participant loop (`:2818-2862`) and prints `i2 = i7 + (size == true ? 1 : 0)` at `:2886`. Both are decompiler artifacts. The smali `01_apktool/base/smali_classes8/X/FJj.1.smali` is authoritative and is cited below.

```text
special C1WY.A04(msg):  N = (R == 0 && C0DS.A0k(chat)) ? 2 : R + 1
normal:                 N = R + (C0DS.A0l(chat) ? P + B : 0)
```

- Special branch: `C233411t.java:2809, 2888-2894`; smali `:700-740` (`R != 0` gives R+1 at `:937`). `C0DS.A0k` is JID type 0/11/18/22/26/7 (`C0DS.java:296-302`).
- Group predicate: `C0DS.A0l` is type 1 or 2 and not type 28 (`C0DS.java:418-421`, `:220-222`), read at `C233411t.java:2813` / smali `:953`. When it is false, P and B are 0 (smali `:961`, `:1123`, `:1528-1532`). A0k is never read in the normal branch.
- P: the participant set is `C1Y6.A08`, the bot-typed keys of the LID participant map `A0A` (`C1Y6.java:212-220`). It is filtered by A0J (`C22614A0g.java:708-719`), which requires type 26/27 and equality with `867051314767696@bot` (`AbstractC192438bI.java:343-347`) or `1273596044787272@bot` (`AbstractC192398bE.java:284-286`, `AbstractC28983Csi.java:10`). Jid equality compares user, server and type (`01_apktool/base/smali/com/whatsapp/infra/core/jid/Jid.smali:142-216`), so a bot device never matches. When the A0J list contains `1273596044787272@bot`, that entry counts only if it is one of the `userJid`s of the message devices `C09460c5.A03(message)`; every other entry counts (smali `:1188-1374`). `R + P` is computed at smali `:1119`. A bot participant enters `A0A` only when the group's addressing mode `C1Y6.A00` is not 0, i.e. LID-addressed: the add path tests `(A0Y || A0W || A0O) && A00 != 0` (`C1Y6.java:65-79`, test at `:66`; `A0O` is JID type 26/27, `C0DS.java:180-186`) and `setLidParticipants` fills `A0A` only under `A00 != 0` (`C1Y6.java:383-397`, test at `:384`). The PN map `A0B` keeps only type-0 users (`C0DS.A0d`, `C0DS.java:264-266`), so in a PN-addressed group `A08` is empty and P is 0. The helper therefore takes `lidAddressed` (`C1Y6.A00 != 0`) and needs it whenever a fixed bot is among the participants.
- B: the message devices (`C09460c5.java:322-337`) are projected to `DeviceJid.userJid` (`AbstractC28974CsZ.java:552-554`) and made distinct (`C0CI.java:461-464`, `:717-725`). They are filtered by `1Rv.A00 && !A0J` (`C233411t.java:2874`, smali `:1390-1484`). There is no participant-membership test. The term is the list size only if the list is non-empty and `C194208eB.A00` is true; the gate is read only after `isEmpty()` (smali `:1488-1528`). `C194208eB.A00 -> A07` reads `C1LV.A0t = (37766, false, false)` (`C194208eB.java:16-18, 47-49`; `C1LV.java:76`). `N = R + P + B` at smali `:1532`.
- `1Rv.A00` (`AbstractC29411Rv.java:6-8`) is `AbstractC19950u6.A03(jid) && !AbstractC194418eW.A00(jid)`.
  - `A03` (`AbstractC19950u6.java:113-121`) accepts a bot user (`C19960u7`, type 26), or a `PhoneUserJid` whose unsigned value is in `[13135550000, 13135559999]` or `[13165550000, 13165550099]` (`:81-86`, `:92-104`).
  - `AbstractC194418eW.A00` (`:6-13`) excludes:
    - `13135550002@s.whatsapp.net`, `13135550202@s.whatsapp.net`, `867051314767696@bot`, `718584497008509@bot` (`C23I.java:208-211`, `C1V4.java:190-192`);
    - `1807055946647697@bot`, `1807055946647698@bot`, `165332417282214@lid` (`C1SR.java:40-47`);
    - `2942131436135992@bot`, `867051314767696555@bot` (`AbstractC19950u6.java:15, 88-90, 107-110`);
    - `1273596044787272@bot`;
    - `1807055946647699@bot` (`AbstractC32625EaX.java:15-18`).

## Business 2.26.40.73, re-read directly

- `C12I.java:2464` A0V; `:2544-2545` special (`1fw.A03`, `A0k`); `:2548` `A0l`; `:2549-2563` A0J participant count; `:2565-2581` message devices `C0ZQ.A03`, `1aw.A00 && !A0J`, gate `C8UL.A08`; `:2589-2591` N; `:2623` persist.
- Smali `smali_classes5/X/89B.smali`:
  - `:692` `1fw.A03`, `:716` `A0k`, `:732` store N, `:929` R+1, `:945` `A0l`;
  - `:1027` R+P, `:1050` devices, `:1099` `userJid`, `:1157/1169` A0J count, `:1189` distinct;
  - `:1242` `1aw.A00`, `:1270` `A0J`, `:1291-1327` isEmpty then gate, `:1347` add B.
- A0J: `smali_classes6/X/9oA.2.smali:4180-4233`, `C219609oA.java:589-600`, `AbstractC188768Pu.java:302-306`, `AbstractC188718Pp.java:301-303`, `AbstractC28061CaL.java:10`.
- Gate: `C8UL.java:51-53` reads `C1OD.A0j = (37766, false, false)` (`C1OD.java:65`).
- `1aw.A00` (`AbstractC31451aw.java:6-8`) has the same structure and constants as consumer `1Rv.A00`:
  - `AbstractC13030hv.java:14, 80-124`;
  - `AbstractC190208Vm.java:6-13`;
  - `AnonymousClass200.java:208-211`;
  - `C29631Uy.java:166-168`;
  - `AbstractC32061bz.java:36-45`;
  - `AbstractC32293EJx.java:15-18`.
- Participants: `C35531ht.java:146-154` (`A08` reads `A0A`); a bot participant enters `A0A` only when `A00 != 0` (`C35531ht.java:599` in the add path, `:318` in `A0V`, `:317-331`), as in the consumer build. Predicates: `AbstractC02670Cj.java:179-185, 219-221, 295-301, 405-408`. Distinct: `AbstractC02370Bd.java:457-460`.

**Difference (recorded, newest implemented):** Business counts every A0J participant in P (`C12I.java:2549-2563`, `89B.smali:1111-1169`), with no device condition for `1273596044787272@bot`. Consumer 2.26.42.2 adds that condition. The helper follows 2.26.42.2, so for a Business account it can give one less than Business when that bot is a participant and the message has none of its devices. The special predicates also differ (`1fw.A03`, `AbstractC34381fw.java:44-46`, against `C1WY.A04`, `C1WY.java:45-48`). The special result is a caller input and is not implemented here.

Consumer 2.26.36.72 (`C247818k.java:2591-2613`) has the same special branch, and `R + count(C3GG.A07 participants)` without the device condition, without B and without an AB read. It is older than both builds above.

## Audit F16 items

1. Membership exclusion `!participants.includes(jid)`: absent in 2.26.42.2 and 2.26.40.73. Removed.
2. Normal additions gated on the group predicate (A0l), not A0k: confirmed. A non-group normal ACK returns R whatever A0k is.
3. Full `1aw.A00`/`1Rv.A00`: implemented with both PN ranges and the eleven excluded identities (`isNativeBotUserJid`, `isNativeAdditionalBotUserJid`).

The `!A0J` polarity is confirmed.

## Limits (not covered, not invented)

- The caller must supply:
  - the special/group/user-chat results;
  - the complete participant set and the group's addressing mode (`lidAddressed`, native `C1Y6.A00 != 0`): `C1Y6.A08` holds bot participants only in a LID-addressed group, so the fixed-bot term is 0 in a PN-addressed group;
  - the message device set (`C09460c5.A03`, including its AB 18225 path);
  - the server's AB 37766 value.

  The engine produces none of these.
- Accepted device strings are `user[:device]@server`, with server `s.whatsapp.net`, `lid`, `interop` or `bot`. Bot devices must use index 0 (2.26.36.72 `C26884Bqx.java:14-20`). The builder rejects hosted, `hosted.lid` and agent forms, because their `userJid` class is not proven from these sources. Participants must be user JIDs, and leading zeros are rejected. These are fail-closed choices, not native behaviour.
- An unknown AB 37766 is kept as `botCountGate: null`. N is then `null` only when B has candidates. Without a server value the app would use its compiled default `false`; the engine does not assume it.
- A native N of 0 returns `null` (deliberate safety divergence).

## Executable cases (fail at `a18c46b873`, pass after)

A temporary probe written against the old API, run in both SQLite drivers, gave `9 failed` before:

| # | Case | Before | After |
| --- | --- | --- | --- |
| Q1 | Non-group normal ACK, A0k true | 6 | 3 |
| Q2 | Non-group normal ACK, A0k unknown | null | 3 |
| Q3 | Bot that is both participant and message device (R=3) | 3 | 4 |
| Q4 | PN bot-range device `13135551234:0@s.whatsapp.net` | 3 | 4 |
| Q5 | Excluded identities (`2942131436135992`, `1807055946647699`, `718584497008509`) | 4 | 3 |
| Q6 | Participant `1273596044787272@bot` without its device | 4 | 3 |
| Q7 | Builder with unknown AB and no candidate | null | context, N=4 |
| Q8 | `867051314767696:3@bot` as A0J | true | false |
| Q9 | Special message with unknown group | null | 4 |

The committed test files also fail against the old helper: the context fields changed (TS2345/TS2561).

## Changed existing assertions

- `ownParticipantCount` is renamed `fixedBotParticipantCount`. A0J is two fixed bots, not the account.
- An additional-bot entry `700:2@bot` / `99:2@bot` is now rejected: B holds `DeviceJid.userJid` projections, never device strings.
- A device-form participant is now rejected.
- A non-group normal ACK with unknown A0k now returns R instead of null; with A0k true it returns 3 instead of 7.
- Unknown AB no longer nulls the builder. It nulls N only when candidates exist, matching the native short-circuit.
- The string classifiers `classifyNativeUserJid`/`isNativeA0kUserJid` were removed. A0k is a caller input, and the old classifier accepted device strings (type 19), which A0k rejects.
- Addressing mode (review R11-R2-04): the tests' `group()` helper now passes `lidAddressed: true`, since those cases model LID-addressed groups (the only mode in which native code keeps bot participants); their assertions are unchanged. New cases: a PN-addressed group with both fixed bots as participants gives P = 0: for R = 3 and one additional bot, N = 4, where the helper gave 6 before the change, and a fixed-bot participant with an unknown addressing mode gives `null`.

## SHA-256

```text
2.26.42.2  cc5eb9a2e20febd2e513012725e98aa0b42a7304dd3af3c00ebe928d4adfb084  02_jadx/sources/X/C233411t.java
2.26.42.2  8c2a30acd263dab9d21e558f1c1b26a0dcf16a98fadc8f5fb4e722fea4572995  01_apktool/base/smali_classes8/X/FJj.1.smali
2.26.42.2  ae2f8856da3e2dc4a4565b871e7aa5d5bd69a6363a53ac43f928a3b4f6052857  01_apktool/base/smali/com/whatsapp/infra/core/jid/Jid.smali
2.26.42.2  1c43f73f9d6b2829d7271d1cb231a1ef4891c6a8676653b2df78037ec29be5ac  02_jadx/sources/X/C1WY.java
2.26.42.2  29453b49fc05ca6dda808e4b5ac1f3c9b4c33855700d4d79ac741a57a4ad4218  02_jadx/sources/X/C0DS.java
2.26.42.2  a0690392604cf10fb18b085ebdec10b7681771519598e05dcac3354121a717f9  02_jadx/sources/X/C1Y6.java
2.26.42.2  b41c5a85b33ea84ef37d4933e3475895566d7b7f2b5dfe01b5e68098e2b491b8  02_jadx/sources/X/C22614A0g.java
2.26.42.2  7f7df68ac3b700c70efd96b22a236d3e77d1bb30da9b2a8d969dba03693b17ce  02_jadx/sources/X/AbstractC192438bI.java
2.26.42.2  a41bd036cdbf6a7f6d748a50407013579616829e0b524d56247e9c34117144d6  02_jadx/sources/X/AbstractC28983Csi.java
2.26.42.2  96b4e5840829fdc8c7d4f68d293678ac3625ca1537ce1defed45009ca1976d01  02_jadx/sources/X/AbstractC192398bE.java
2.26.42.2  87e98b30bf548bbfcc47c43612d7a69591854c9df3d825efa94adc3ba2049823  02_jadx/sources/X/AbstractC29411Rv.java
2.26.42.2  d1a21e23e785d7996553ec68f8bf05095102c142f4b033c2619b0b5da0a57a44  02_jadx/sources/X/AbstractC194418eW.java
2.26.42.2  391fe7539c616be2fee5072be38e30510aa4e6a6de83fd864509b79d0d57d166  02_jadx/sources/X/AbstractC19950u6.java
2.26.42.2  096a8457ec75a86ba1212dcf2d2d72d208ad910bb3f1efe489d4fbfaa5b5424f  02_jadx/sources/X/C1V4.java
2.26.42.2  cbd156a0c2cda995847b67817490279dc54181c481cfa4276799ba07e51ed676  02_jadx/sources/X/C1SR.java
2.26.42.2  562d8f7acda268bd1407f65e0ceab84f83a0a388a6fd70f8646f9ebaae66de55  02_jadx/sources/X/AbstractC32625EaX.java
2.26.42.2  9b27d8efd2ae3f342387e450cab85999f048bec6e38898e7611e5541f4df3e35  02_jadx/sources/X/C23I.java
2.26.42.2  9e9b04a95d03efd5dc69fcfee2c9d35a6caa8b0a313973e8ded14bfaa6c683c6  02_jadx/sources/X/C194208eB.java
2.26.42.2  e2fc03c206eba4f01d7c0d550b29c0986bf455559fdfb714d408d0afc416644d  02_jadx/sources/X/C1LV.java
2.26.42.2  ce05457e0e0268b736e9bed2573e90e52c49b722abc6faaf7a215157fc8b3cea  02_jadx/sources/X/C09460c5.java
2.26.42.2  c20892902ff3a339297e50021ec47ef75dd2bd1ba78516eb2cfbb25026d898df  02_jadx/sources/X/AbstractC28974CsZ.java
2.26.42.2  86185f7a758d33195a9098af1c4cbe460b1a0f6a715d09ddc1c8fc6691e19bb7  02_jadx/sources/X/C0CI.java
w4b 2.26.40.73  f6f51dbb2d5d6fe66e350663200e51532c77123ad03e6a0b9373d57ad58448ba  02_jadx/sources/X/C12I.java
w4b 2.26.40.73  dabb4f3fd77c940ee99883a02462a11708722224a4bf554d2eb8143de5baab4e  01_apktool/base/smali_classes5/X/89B.smali
w4b 2.26.40.73  63348ad0b0e4e76d7f27dac94609417c4eecf531b44e9271ccd3ad6452525d61  01_apktool/base/smali_classes6/X/9oA.2.smali
w4b 2.26.40.73  112ad95c861dd3bee49da80bdfc52acb046da286647dbb7dcde428d5f3b3fb05  02_jadx/sources/X/C219609oA.java
w4b 2.26.40.73  2e24da2be64ba51fca3c1c46c1c4314a1fc2c9b4a3e604dcc17d4096bcddbed5  02_jadx/sources/X/AbstractC188768Pu.java
w4b 2.26.40.73  20d3ec8933cf37d455560b72091ad258c732c1d348e37457b8517a6c10aebabd  02_jadx/sources/X/AbstractC188718Pp.java
w4b 2.26.40.73  361f97975f492cb1be335feb8e763f1ed51f0714367e22611ca8a6e9f6bd65b2  02_jadx/sources/X/AbstractC28061CaL.java
w4b 2.26.40.73  98725d0533e6089edcf90c8008dd11bff7f0c4a0223d5c04b6895b1ed2a768b9  02_jadx/sources/X/AbstractC31451aw.java
w4b 2.26.40.73  11527ed6b5dfe96d947aead43ec417dc46272b83d5081900ff861d596a6809b3  02_jadx/sources/X/AbstractC190208Vm.java
w4b 2.26.40.73  b10b1b311c8722d2b59226068bbd74e7f0243b4a50cb439706cbab137a7463af  02_jadx/sources/X/AbstractC13030hv.java
w4b 2.26.40.73  370229bac294499b5524d988e45575b818a2f5c53b8eb7a2cc187c255ad63ce5  02_jadx/sources/X/C29631Uy.java
w4b 2.26.40.73  bbcd045987152cd7aae372459fdaa025ac8b676a703d573efb16f0872e9b2dbd  02_jadx/sources/X/AnonymousClass200.java
w4b 2.26.40.73  eabd6872c280d7f7bfc18d54d4ea20636289c6c99c9471c1fbdea24ec05e44d0  02_jadx/sources/X/AbstractC32061bz.java
w4b 2.26.40.73  1728a320007c0b3ab0ccfa9faea38bebf815cff47496a367776ebec2c8326191  02_jadx/sources/X/AbstractC32293EJx.java
w4b 2.26.40.73  33ef87425abd6864672c7eb482f389f32e1a2c983334b21351341fd2572279db  02_jadx/sources/X/C8UL.java
w4b 2.26.40.73  6383db4d28322b5715f54e23342d2cab60baacf2c2b714aed5fc9e65f9e4a5a6  02_jadx/sources/X/C1OD.java
w4b 2.26.40.73  59944faf5097c791876c7f8f05c6cf472bc4e28c841d6edb276026cc3c763a8d  02_jadx/sources/X/AbstractC02670Cj.java
w4b 2.26.40.73  4ecc012aac2cd4811b533bba9064da8fb4fd213d7cc3cca90c677620d9e8aa19  02_jadx/sources/X/AbstractC34381fw.java
w4b 2.26.40.73  99b5de911740f61965f362252ed9fb326058dcff1dc6a7055130d48de192a9a9  02_jadx/sources/X/C35531ht.java
w4b 2.26.40.73  e6b7069c8126b139feebcdbca097a12ffa1e170b59fcb52cc0781365d22e2b08  02_jadx/sources/X/C0ZQ.java
2.26.36.72  339de497530dd49540497596dec1f01f5057633e327d5993e53a8a1480f4d1c9  02_jadx/sources/X/C247818k.java
2.26.36.72  1fbb9636e79a68eae42b184b95eb8767ab7f42d2f41e0e1e0d6361f10f147169  02_jadx/sources/X/C3GG.java
2.26.36.72  207ceb33d409c137cdcfad15a6bc1b47db84d30cb7f1e59b230bab9ae0a68796  02_jadx/sources/X/C0D8.java
2.26.36.72  4481346d93f9934fdadf414713151722306e7b47e5857a2dad0eb27bec278d24  02_jadx/sources/X/C31471Yz.java
2.26.36.72  2f40637bdd620bf67c246257b9d5a5a33d99c070a232af3e1b57d22e955df479  02_jadx/sources/X/C26884Bqx.java
2.26.36.72  87d540c0b34194f4771699e14e4c86054a7905ebaa24d2ec725afe0c54f077b4  02_jadx/sources/X/C02860Cz.java
2.26.36.72  aac13802c2807ee407741f0d079d625fb24c41eb609fa24429fdfeeefdabf5a9  02_jadx/sources/com/whatsapp/infra/core/jid/Jid.java
```
