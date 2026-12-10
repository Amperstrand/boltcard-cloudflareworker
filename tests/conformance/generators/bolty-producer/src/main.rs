//! Cross-language fixture producer: runs the REAL bolty-rs `bolty-core`
//! derivation + PICC/SUN code (Amperstrand/bolty-rs, GPL-3.0-or-later) and
//! prints its outputs. Build-time tool for the fixture generator only: it is
//! linked by path from a local checkout and is not part of the Worker.
//!
//! Line protocol on stdin (TAB-separated, one job per line), one line out:
//!   D <issuer_hex> <uid_hex> <version>      -> card_key k0 k1 k2 k3 k4 card_id
//!   P <k1_hex> <uid_hex> <counter>          -> p_hex            (0xC7 layout)
//!   C <k2_hex> <uid_hex> <counter>          -> c_hex            (0xC7 layout)
//!   V <k1_hex> <k2_hex> <p_hex> <c_hex>     -> ok|reject uid_hex ctr_hex c_ok
//!   N <k1_hex> <counter>                    -> p_hex            (0x40 UID-less layout)
//!   M <k2_hex> <counter>                    -> c_hex            (0x40 UID-less layout)
//!   X <key_hex> <message_hex>               -> cmac_hex          (bolty-core derivation::aes128_cmac)
use std::io::{self, BufRead, Write};

use aes::cipher::{BlockCipherEncrypt, KeyInit};
use bolty_core::derivation::BoltcardDeterministicDeriver;
use bolty_core::picc::{picc_decrypt_p, picc_verify_c, sdm_build_sv2, sdm_build_sv2_no_uid};
use bolty_core::uid::CardUid;

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn key16(s: &str) -> Option<[u8; 16]> {
    let v = unhex(s)?;
    if v.len() != 16 {
        return None;
    }
    let mut k = [0u8; 16];
    k.copy_from_slice(&v);
    Some(k)
}

fn uid7(s: &str) -> Option<CardUid> {
    let v = unhex(s)?;
    if v.len() != 7 {
        return None;
    }
    let mut u = [0u8; 7];
    u.copy_from_slice(&v);
    Some(CardUid::new(u))
}

fn ecb_encrypt(k1: &[u8; 16], block: &mut [u8; 16]) {
    aes::Aes128::new(k1.into()).encrypt_block(block.into());
}

fn le3(counter: u32) -> [u8; 3] {
    [counter as u8, (counter >> 8) as u8, (counter >> 16) as u8]
}

/// c = odd bytes of CMAC(CMAC(K2, SV2), empty) using bolty-core's own CMAC.
fn sun_c(k2: &[u8; 16], sv2: &[u8; 16]) -> String {
    let ks = bolty_core::derivation::aes128_cmac(k2, sv2);
    let cm = bolty_core::derivation::aes128_cmac(&ks, &[]);
    hex(&[cm[1], cm[3], cm[5], cm[7], cm[9], cm[11], cm[13], cm[15]])
}

fn picc_block(uid: Option<&CardUid>, counter: u32) -> [u8; 16] {
    let mut b = [0u8; 16];
    let c = le3(counter);
    match uid {
        Some(u) => {
            b[0] = bolty_core::picc::PICC_FORMAT_BOLTCARD;
            b[1..8].copy_from_slice(u.as_bytes());
            b[8..11].copy_from_slice(&c);
        }
        None => {
            b[0] = bolty_core::picc::PICC_FORMAT_BOLTCARD_NO_UID;
            b[1..4].copy_from_slice(&c);
        }
    }
    b
}

fn run(line: &str, out: &mut impl Write) {
    let f: Vec<&str> = line.split('\t').collect();
    let reply = match f.first().copied() {
        Some("D") => {
            let (Some(issuer), Some(uid), Ok(version)) = (key16(f[1]), uid7(f[2]), f[3].parse::<u32>()) else {
                return writeln!(out, "ERR").unwrap();
            };
            let k = BoltcardDeterministicDeriver::derive_keys(&issuer, uid, version);
            format!(
                "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                hex(k.card_key.as_bytes()),
                hex(k.k0.as_bytes()),
                hex(k.k1.as_bytes()),
                hex(k.k2.as_bytes()),
                hex(k.k3.as_bytes()),
                hex(k.k4.as_bytes()),
                hex(&k.card_id)
            )
        }
        Some("P") => {
            let (Some(k1), Some(uid), Ok(counter)) = (key16(f[1]), uid7(f[2]), f[3].parse::<u32>()) else {
                return writeln!(out, "ERR").unwrap();
            };
            let mut b = picc_block(Some(&uid), counter);
            ecb_encrypt(&k1, &mut b);
            hex(&b)
        }
        Some("C") => {
            let (Some(k2), Some(uid), Ok(counter)) = (key16(f[1]), uid7(f[2]), f[3].parse::<u32>()) else {
                return writeln!(out, "ERR").unwrap();
            };
            sun_c(&k2, &sdm_build_sv2(uid.as_bytes(), counter))
        }
        Some("N") => {
            let (Some(k1), Ok(counter)) = (key16(f[1]), f[2].parse::<u32>()) else {
                return writeln!(out, "ERR").unwrap();
            };
            let mut b = picc_block(None, counter);
            ecb_encrypt(&k1, &mut b);
            hex(&b)
        }
        Some("M") => {
            let (Some(k2), Ok(counter)) = (key16(f[1]), f[2].parse::<u32>()) else {
                return writeln!(out, "ERR").unwrap();
            };
            sun_c(&k2, &sdm_build_sv2_no_uid(counter))
        }
        Some("X") => {
            let (Some(key), Some(msg)) = (key16(f[1]), unhex(f[2])) else {
                return writeln!(out, "ERR").unwrap();
            };
            hex(&bolty_core::derivation::aes128_cmac(&key, &msg))
        }
        Some("V") => {
            let (Some(k1), Some(k2)) = (key16(f[1]), key16(f[2])) else {
                return writeln!(out, "ERR").unwrap();
            };
            match picc_decrypt_p(&k1, f[3]) {
                None => "reject\t-\t-\t-".to_string(),
                Some(picc) => {
                    let c_ok = picc_verify_c(&k2, &picc, f[4]);
                    let uid = picc.uid.map(|u| hex(&u)).unwrap_or_else(|| "-".into());
                    let ctr = format!("{:06x}", picc.counter);
                    format!("{}\t{}\t{}\t{}", if c_ok { "ok" } else { "reject" }, uid, ctr, c_ok)
                }
            }
        }
        _ => "ERR".to_string(),
    };
    writeln!(out, "{reply}").unwrap();
}

fn main() {
    let stdin = io::stdin();
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        if let Ok(l) = line {
            if !l.trim().is_empty() {
                run(&l, &mut out);
            }
        }
    }
}
