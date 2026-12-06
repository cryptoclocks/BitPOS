<!-- BitPOS LN edition, 2026-12-06. See ln/PROVENANCE.md. -->
# แผนขึ้น OCI: BitPOS LN (Lightning)

สถานะ: **ขั้น 0–5 เสร็จแล้ว `bitpos-ln` รันอยู่บน OCI** · ขั้น 6 (Cloudflare) เสร็จ · Mini แฟลชแล้วและต่อ server ได้ · ขั้น 7 รอจ่ายจริง · 6 ธ.ค. 2026

## 1. สิ่งที่พบจากการตรวจ

| เรื่อง | ผล | ผลต่อแผน |
|---|---|---|
| Solana ตัวที่รันจริง | `~/bitpos-runtime` ตรงกับ branch `codex/bitpos-h2-local-scope-20261027` (`e9d8afd6`) ไฟล์ตรงกันทุก byte (เทียบ `index.ts`, `orders.ts`) | **ฐานของ LN ตอนนี้เก่ากว่าตัวที่รันจริง** |
| Migration บน DB จริง | มี 238 ไฟล์ รวม 138–198 (Solana), 300–330 (Meta), 400–406 (PayPal), 500–503 (NEAR) ยังไม่มี 600 | ขั้น 0 เสร็จแล้ว: โค้ด LN ย้ายไปอยู่บน `e9d8afd6` และทดสอบกับ schema 238 ไฟล์ + 600 แล้ว |
| งานที่ยังไม่ commit ในโฟลเดอร์หลัก | ไฟล์ทั้ง 340 ไฟล์มีอยู่ใน h2 แล้ว (275 ไฟล์ตรงกัน, 65 ไฟล์เป็นรุ่นเก่ากว่า h2) | งานนี้เป็นรุ่นก่อนหน้าของ h2 |
| BitPOS ตัวอื่น | runtime/meta/paypal/near ใช้ `network_mode: host` | host network ต่อเข้า docker network ไม่ได้ |
| DB | `bitpos-staging-db-1` อยู่ใน `bitpos-staging_default` (ไม่ใช่ internal) | container LN ต่อ network นี้เพื่อใช้ DB และออก internet (ดึงราคา BTC) ได้ |
| พอร์ตที่ใช้แล้ว | 3102–3106, 4321–4381 | LN ใช้ **3108** (API) และ **4391** (เว็บ) |
| Image | `bitpos-runtime:current` (966 MB) | pin ใหม่เป็น `bitpos-ln-base:pinned` โดยไม่ build เพราะดิสก์ใช้ไปแล้ว 91% |
| Cloudflare tunnel | ใช้ token และตั้ง route ในหน้า dashboard | ต้องเพิ่ม hostname ผ่าน dashboard |

## 2. โครงที่เสนอ

```
ลูกค้า ─ Cloudflare ─ ln-pay.cashlessthailand.com ─► 127.0.0.1:4391  bitpos-ln-web   (host network, ไม่มี secret)
                                                          │ /api allow-list
                                                          ▼
                                     127.0.0.1:3108  bitpos-ln-api ─┬─ bitpos-staging_default ─► bitpos-staging-db-1 (DB เดิม)
                                     bitpos-ln-worker               │                           + ออก internet: ราคา BTC
                                                                    └─ bitpos-lnbits (internal ใหม่) ─► lnbits-clean:5000
                                                                                                      (webhook ย้อนกลับทางเดียวกัน)
lnbits-clean ─ wallet-private (internal เดิม) ─► lnd-clean      ← ไม่แตะ
```

- `bitpos-lnbits` เป็นแบบ **internal** มีแค่ `lnbits-clean` กับ `bitpos-ln-api/worker` ทำให้ LNbits ยังออก internet ไม่ได้ และ LND ยังอยู่เฉพาะ `wallet-private`
- API/worker ใช้ `DATABASE_URL` และ `AUTH_URL` ชุดเดิมจาก `runtime.env` แต่เปลี่ยน host เป็นชื่อ container ใน network (`bitpos-staging-db-1:5432`, `bitpos-staging-auth-1:9999`) ใช้ role `bitpos_app` ตัวเดิม
- key: สร้าง `~/bitpos-private/ln/wallets.json` (mode 600) บนเซิร์ฟเวอร์โดยตรง โดยอ่าน invoice key จาก DB ของ LNbits แบบ read-only ทำให้ key ไม่ต้องเดินทางผ่าน Mac
- `LN_WEBHOOK_BASE_URL=http://bitpos-ln-api:3108` ถ้า LNbits ไม่ยอมยิง webhook ไป IP ภายใน worker ยังเช็กทุก 3 วินาทีอยู่แล้ว
- **worker ของ LN ทำเฉพาะงาน Lightning** (`apps/worker/src/ln/main.ts`) เพราะ worker ตัวเต็มทำงานคืนเงิน จ่ายไรเดอร์ และ loyalty ของ Solana ด้วย ซึ่ง `bitpos-runtime-worker` รันอยู่แล้ว ถ้ารันซ้ำจะทำงานซ้อนกัน
- API ของ LN ไม่มี key Solana (`DEVNET_PRIVATE_DIR` ชี้ไปที่ว่าง) จึงเซ็นธุรกรรม Solana ไม่ได้ และ demo quick sign-in ใช้ไม่ได้ ส่วนการล็อกอินร้านปกติผ่าน auth ยังใช้ได้
- API ฟังพอร์ต 3001 ใน container และเปิดให้ host ที่ `127.0.0.1:3108` เท่านั้น ส่วน webhook ใช้ `http://bitpos-ln-api:3001`
- ใน `ln.env` (ขั้น 4) ต้องเปลี่ยน host ของ `DATABASE_URL`/`ADMIN_DATABASE_URL` เป็น `bitpos-staging-db-1:5432` และ `AUTH_URL` เป็น `http://bitpos-staging-auth-1:9999` ส่วน URL DB อื่นใน runtime.env ที่ชี้ `127.0.0.1` จะใช้ไม่ได้ใน container นี้ ทำให้ฟีเจอร์ food/push ปิดอยู่ใน LN ซึ่งไม่กระทบการรับเงิน
- เพดานต่อบิล `max_invoice_sat` = 40,000 (inbound ที่เหลือราว 48,000)

## 3. ขั้นตอน (ขออนุมัติทีละขั้น)

| ขั้น | งาน | ทำที่ไหน | ย้อนกลับ |
|---|---|---|---|
| **0** ✅ เสร็จ 6 ธ.ค. | ย้ายโค้ด LN (ไฟล์ใหม่ + hook 4 จุด) ไปตั้งบน `e9d8afd6` (ตัวที่รันจริง) แล้วรันเทสต์ใหม่กับ schema ที่มี migration ครบ 238 ไฟล์ + 600 แล้ว commit ใน branch local | Mac | ลบ branch |
| **1** ✅ เสร็จ 6 ธ.ค. | เขียน `tools/ln/deploy-oci.sh` (preflight แบบอ่านอย่างเดียว / `--apply`) และ `infra/ln/compose.yaml` ตามแบบ NEAR แล้วรัน preflight | Mac + อ่านเซิร์ฟเวอร์ | — |
| **2** ✅ เสร็จ 6 ธ.ค. (backup `~/bitpos-private/ln/backups/bitpos-pre600-20261206T045837Z.dump` 1.2G) | backup schema `bitpos` (pg_dump) แล้ว apply **600 ไฟล์เดียว** ซึ่งเป็นแบบเพิ่มอย่างเดียว | เซิร์ฟเวอร์ | `DROP` ตาราง `ln_*` / restore |
| **3** ✅ เสร็จ 6 ธ.ค. (backup `backups/compose.json.bak-bitpos-lnbits-20261206T050337Z`) | สร้าง network `bitpos-lnbits --internal` แล้ว `docker network connect` ให้ `lnbits-clean` (ต่อสดได้ ไม่ต้องรีสตาร์ท) จากนั้น backup `/srv/lightning-clean-20261109/compose.json` และเพิ่ม network นี้ลงไปให้คงอยู่ | เซิร์ฟเวอร์ (root) | `network disconnect` + คืน backup |
| **4** ✅ เสร็จ 6 ธ.ค. | สร้าง `~/bitpos-private/ln/{ln.env,wallets.json}` (mode 600) | เซิร์ฟเวอร์ | ลบไฟล์ |
| **5** ✅ เสร็จ 6 ธ.ค. | `docker compose -p bitpos-ln up -d` เฉพาะ project ตัวเอง แล้วเช็ก health | เซิร์ฟเวอร์ | `compose -p bitpos-ln down` |
| 6 | เพิ่ม hostname `ln-pay.` / `ln-pos.cashlessthailand.com` → `http://127.0.0.1:4391` | Cloudflare dashboard (คุณ) | ลบ hostname |
| 7 | ผูก wallet `BITPOS-Lightning` กับร้าน แล้วจ่ายจริง 21 sats จากกระเป๋าของคุณ ตรวจออร์เดอร์, ยอดใน LNbits และ log `bitterm-payout` | คุณจ่าย, ผมตรวจ | ปิด `enabled` |

สิ่งที่จะไม่ทำ: แตะ `lnd-clean` / `wallet-private` / Bitterm, รีสตาร์ท `lnbits-clean`, เปิดพอร์ตหรือ firewall, build image ใหม่, prune, `down` project อื่น, `--remove-orphans`

### ผล preflight ขั้น 1 (6 ธ.ค. 2026)

`OCI_HOST=<user@oci-host> OCI_SSH_KEY=<private key path> tools/ln/deploy-oci.sh` ผ่าน: disk เหลือ 20G, image runtime พร้อม (จะ tag เป็น `bitpos-ln-base:pinned` โดยไม่ build), พอร์ต 3108/4391 ว่าง, DB/auth อยู่บน `bitpos-staging_default`, `lnbits-clean` ยังอยู่บน `wallet-private`, module ครบใน image (229 ไฟล์, 0 missing) และ compose file ใช้ได้ (uid 1001)
ที่ยังเป็น TODO: ขั้น 2 (migration 600), ขั้น 3 (network `bitpos-lnbits` + บันทึกลง compose.json), ขั้น 4 (`ln.env`, `wallets.json`) โดย `--apply` จะไม่ยอมรันจนกว่า TODO จะหมด

### ผลการ deploy (6 ธ.ค. 2026)

- ร้านใหม่ **BitPOS Lightning** `4c4e4254-4c4e-4254-8c4e-425400000001` ผูกกับ wallet `BITPOS-Lightning` (`df77a4fa…`) เพดาน 40,000 sats ต่อบิล
- บัญชี owner/manager/staff `@bitpos-lightning.test` รหัสผ่านอยู่ใน `~/bitpos-private/ln/staff-login.json` บนเซิร์ฟเวอร์
- เมนูเริ่มต้นราคา USD เจ้าของแก้ได้ในหน้า POS
- Mini "Counter screen" มี credential ใหม่อยู่ใน `~/bitpos-private/ln/mini-counter.json` (และ `~/.bitpos-ln/mini-counter.json` บน Mac) ทดสอบ websocket ตอบ 101 แล้ว
- ทดสอบจริง: บิล 2.00 USD → invoice LNbits 4,567 sats (BOLT11 ยาว 339 ตัว) ยังไม่ได้จ่าย
- **webhook ปิดอยู่:** LNbits ไม่ยอมรับ callback origin ภายในตามการตั้งค่า admin จึงใช้การเช็กสถานะแทน (worker และหน้าเว็บ) และไม่ได้แก้การตั้งค่าของ LNbits
- **Cloudflare (เจ้าของทำ):** เพิ่ม public hostname ใน tunnel "BitPOS" ตามลำดับนี้
  1. `ln-pos.cashlessthailand.com` path `^/api/device$` → `http://127.0.0.1:3108` (ให้ Mini ต่อ websocket)
  2. `ln-pos.cashlessthailand.com` → `http://127.0.0.1:4391`
  3. `ln-pay.cashlessthailand.com` → `http://127.0.0.1:4391`
- **Mini:** firmware ใหม่มีปุ่ม Lightning บนหน้า QR ซึ่งจะขอ invoice จาก `ln-pay` แล้วแสดง QR BOLT11 ส่วน QR เดิมยังเปิดหน้าเว็บ `ln-pay` ได้ แฟลชลง app0 แล้ว (6 ธ.ค.) ป้ายหัวจอเป็น LIGHTNING ก่อนแฟลชสำรอง NVS และ otadata ไว้ที่ `~/.bitpos-ln/` เขียน NVS ใหม่โดยเก็บ Wi-Fi ไว้ และรีเซ็ต otadata ให้บูต app0 (app1 ยังเป็น firmware Meta) รอบแรกจอกระพริบเพราะบูตวน: buffer และ stack ของ LN กิน RAM ภายในจน `esp_wifi_init` ล้ม แก้โดยย้ายไป PSRAM และจองเมื่อกดปุ่มครั้งแรก ตอนนี้ต่อ websocket ค้างได้ ยังไม่ได้ทดสอบปุ่ม Lightning บนเครื่องจริง
- หน้า POS ต้องมี Mini ต่ออยู่จึงจะส่งบิลได้

## 4. เรื่องที่ต้องตัดสินใจ

1. ~~ฐานโค้ด~~ ตัดสินแล้ว: ย้ายไปตั้งบน h2 `e9d8afd6` (ขั้น 0)
2. ~~ร้าน~~ ตัดสินแล้ว: สร้างร้านใหม่ "BitPOS Lightning"
3. **โดเมน:** `ln-pay` / `ln-pos.cashlessthailand.com` หรือชื่ออื่น
