<!-- BitPOS Lightning (LN) edition, started 2026-12-06. See ln/PROVENANCE.md. -->
# BitPOS × Lightning (LNbits): แผนงาน

อัปเดตล่าสุด 6 ธ.ค. 2026

## 1. เป้าหมาย

BitPOS รุ่นนี้รับ bitcoin ผ่าน Lightning Network ร้านได้เงินเป็น sats เข้า wallet ของร้านใน LNbits ที่รันอยู่บน OCI ของเจ้าของ (`lnbits-clean` → `lnd-clean`) ส่วนรุ่น Solana ยังทำงานแยกเหมือนเดิม

## 2. โฟลเดอร์และ Git

| เรื่อง | ค่า |
|---|---|
| โฟลเดอร์งาน | `~/Desktop/BitPOS-LN` (git worktree) |
| Branch | `lightning/lnbits-2026` (อยู่ในเครื่องเท่านั้น ยังไม่ได้ push) |
| จุดตั้งต้น | tag `ln-baseline` = `e9d8afd6` (h2 ตัวที่รันจริงบน OCI) ตั้งแต่ขั้น 0 วันที่ 6 ธ.ค. 2026 ก่อนหน้านั้นใช้ `a79544fc` บวกงาน Solana ที่ยังไม่ได้ commit (ดู PROVENANCE) |
| ไฟล์ลับ | `~/.bitpos-ln/` (นอก repo) ใช้ Invoice/read key เท่านั้น ห้ามใช้ admin key |
| พื้นที่เขียนโค้ดใหม่ | `apps/api/src/ln/`, `apps/worker/src/ln/`, `apps/web/src/components/ln/`, `apps/web/src/lib/ln-*`, `supabase/migrations/6xx_ln_*`, `tests/ln-*`, `tools/ln/`, `infra/ln/`, `ln/` |

## 3. สถานะเซิร์ฟเวอร์ (ตรวจแบบอ่านอย่างเดียว 6 ธ.ค. 2026)

| เรื่อง | ผล |
|---|---|
| LND | v0.21.6, `SERVER_ACTIVE`, synced chain/graph, มี channel ที่ active 1 ช่อง |
| Channel | ขนาด 200,000 sats, local 148,514, remote 50,378, สำรองข้างละ 2,000 |
| รับได้จริง | ประมาณ **48,378 sats** รวมทุกร้าน |
| LNbits | v1.7.1, `Backend LndRestWallet connected` (29 พ.ย.) |
| Wallet ของ BitPOS | `BITPOS-Lightning` (`df77a4fa…`) สร้างแล้ว invoice key อยู่ใน `~/.bitpos-ln/lnbits.env` ทดสอบ invoice 1 sat ผ่าน (รอบแรกได้ 520 แล้วลองใหม่ผ่าน) |
| `bitpos-staging` | ทำงานอยู่ (db/auth/rest/storage) |
| `bitpos-runtime-api/worker` | ใช้ **host network** จึงต่อเข้า docker bridge network ไม่ได้ |
| ดิสก์ | ใช้ไป 91% (เหลือ 20 GB) |

## 4. สถาปัตยกรรมที่เสนอ (ยังไม่ได้อนุมัติ)

- compose project ใหม่ `bitpos-ln` บน OCI แยกจาก `bitpos-runtime`
- backend ของ LN อยู่ใน network ใหม่ `bitpos-lnbits` ซึ่งมีแค่มันกับ `lnbits-clean` แล้วเรียก `http://lnbits-clean:5000` และต่อ `bitpos-staging_default` เพื่อใช้ DB ตัวเดิม
- ไม่เปิด LNbits ออก internet, ไม่ต่อ BitPOS เข้า `wallet-private`, ไม่แตะ `lnd-clean`/Bitterm
- `docker network connect` จะหายเมื่อสร้าง container ใหม่ ต้องเพิ่มลง compose ของ LNbits ด้วย (ต้อง backup และขออนุมัติก่อน)

## 5. การจ่ายเงิน

1. Quote ฝั่งเซิร์ฟเวอร์: บาท (สตางค์ จำนวนเต็ม) → sats (จำนวนเต็ม) ด้วยราคาตลาดที่ตรึงไว้ บันทึกแหล่งราคา อัตรา และเวลาไว้กับ order
2. สร้าง invoice: `POST /api/v1/payments` `{out:false, amount, memo:<order id>, expiry:600, webhook}` แล้วเก็บ `payment_hash` + `bolt11` ผูกกับ payment attempt (unique)
3. หน้า POS/จอ Mini แสดง QR `bolt11` และนับถอยหลังตาม expiry
4. ยืนยัน: webhook ทำหน้าที่ปลุกอย่างเดียว ต้องยืนยันด้วย `GET /api/v1/payments/<hash>` ทุกครั้ง และตรวจ `paid`, ยอด msat ตรงกับ quote, `payment_hash` ตรงกับ attempt และ wallet ถูกต้อง
5. ใช้ transaction + outbox + dedupe แบบเดียวกับรุ่น Solana และให้ worker reconcile invoice ที่ค้างหรือหมดอายุ
6. ถ้าสร้าง invoice แล้วได้ 520/เชื่อมต่อไม่ได้ ให้ลองใหม่แบบจำกัดครั้ง และผูกกับ attempt เฉพาะ hash ที่บันทึกไว้ (invoice ที่ไม่ได้ใช้ปล่อยให้หมดอายุ)
7. LNbits ดึงราคาตลาดไม่ได้ (ไม่มี internet โดยตั้งใจ) BitPOS ต้องคำนวณบาท→sats เอง
8. ก่อนสร้าง invoice ตรวจว่ายอดไม่เกิน inbound ที่เหลือ (ค่าแนะนำ) ถ้าเกินให้เตือนแคชเชียร์

## 6. ลำดับงาน

| ขั้น | งาน | ใครทำ |
|---|---|---|
| A | ตรวจความพร้อมแบบอ่านอย่างเดียว | ✅ เสร็จ 6 ธ.ค. |
| B | สร้าง wallet `BITPOS-<ร้าน>` ใน LNbits UI | ✅ เจ้าของ 6 ธ.ค. |
| B2 | อ่าน invoice key จาก DB แบบ read-only แล้วเขียนลง `~/.bitpos-ln/` และทดสอบ invoice 1 sat | ✅ Claude 6 ธ.ค. |
| C1 | เขียนโค้ด LN rail + migration + เทสต์ บนเครื่อง (ใช้ LNbits stub) | Claude |
| C2 | สร้าง network `bitpos-lnbits` + compose `bitpos-ln` บน OCI | Claude (ต้องขออนุมัติแต่ละขั้น) |
| D | ทดสอบจริง 21 sats จาก wallet ของเจ้าของ + ตรวจ log ตู้ ATM | เจ้าของจ่ายเงิน, Claude ตรวจ |

## 7. ข้อห้าม

ห้ามจ่าย invoice, ย้ายเงิน, เปิด/ปิด channel, รีสตาร์ท `lnd-clean`, รีบูตเซิร์ฟเวอร์, ติดตั้ง extension หรือเปิดพอร์ต ถ้าจำเป็นต้องรีสตาร์ท `lnbits-clean` ต้องแจ้งก่อน เพราะตู้ ATM ใช้ตัวเดียวกัน และห้ามแสดง key/macaroon ในแชท, log หรือ git
