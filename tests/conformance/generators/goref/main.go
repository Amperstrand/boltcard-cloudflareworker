// Cross-language fixture producer on top of the Bolt Card Go reference
// implementation (boltcard/boltcard crypto/crypto.go, copied byte-for-byte
// into refcrypto/ by regenerate.py) and its pinned CMAC library
// github.com/aead/cmac.
//
// The reference is a VERIFIER: it has no key derivation and no PICC
// encryption, so this producer emits only (a) raw AES-CMAC known answers,
// (b) the SUN MAC of a tap (aead/cmac, producer side) and (c) decrypt +
// verify verdicts computed with the reference functions themselves.
//
// CLI: one JSON job document on stdin, one JSON result document on stdout.
package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"

	"github.com/aead/cmac"

// The reference file is `package crypto`; it is imported under the name
// refcrypto only to keep it apart from the standard library. It is copied
// from the reference checkout by regenerate.py at generation time and is
// not part of this repository.
	refcrypto "bcwgoref/refcrypto"
)

type CMACJob struct{ ID, Key, Message string }

type DeriveJob struct {
	ID, IssuerKey, UID string
	Version            int
}

type TapJob struct {
	ID, UID, K1, K2 string
	Counter         int
	WindowHex       string `json:"window_hex"`
}

type VerifyJob struct {
	ID, K1, K2, P, C string
	WindowHex        string
}

type Jobs struct {
	CMAC   []CMACJob   `json:"cmac"`
	Derive []DeriveJob `json:"derive"`
	Taps   []TapJob    `json:"taps"`
	Verify []VerifyJob `json:"verify"`
}

// check_cmac is a transcription of check_cmac in boltcard/boltcard
// lnurlw/lnurlw_request.go (MIT License, Copyright (c) 2022 Peter Rounce):
// SV2 layout, then the reference crypto.Aes_cmac. ctr is the raw
// little-endian PICCData[8..11].
func check_cmac(uid, ctr, k2, cmacValue []byte) bool {
	sv2 := make([]byte, 16)
	sv2[0] = 0x3c
	sv2[1] = 0xc3
	sv2[2] = 0x00
	sv2[3] = 0x01
	sv2[4] = 0x00
	sv2[5] = 0x80
	sv2[6] = uid[0]
	sv2[7] = uid[1]
	sv2[8] = uid[2]
	sv2[9] = uid[3]
	sv2[10] = uid[4]
	sv2[11] = uid[5]
	sv2[12] = uid[6]
	sv2[13] = ctr[0]
	sv2[14] = ctr[1]
	sv2[15] = ctr[2]

	cmacVerified, err := refcrypto.Aes_cmac(k2, sv2, cmacValue)
	return err == nil && cmacVerified
}

func hexB(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		return nil
	}
	return b
}

func sunMac(k2, sv2 []byte) string {
	c2, err := aesNew(k2)
	if err != nil {
		return ""
	}
	ks, err := cmac.Sum(sv2, c2, 16)
	if err != nil {
		return ""
	}
	c3, err := aesNew(ks)
	if err != nil {
		return ""
	}
	cm, err := cmac.Sum([]byte{}, c3, 16)
	if err != nil {
		return ""
	}
	return hex.EncodeToString([]byte{cm[1], cm[3], cm[5], cm[7], cm[9], cm[11], cm[13], cm[15]})
}

func run(jobs Jobs) map[string]any {
	out := map[string]any{"cmac": map[string]string{}, "derive": nil, "taps": map[string]any{}, "verify": map[string]any{}}
	cmacs := out["cmac"].(map[string]string)
	for _, j := range jobs.CMAC {
		c, err := aesNew(hexB(j.Key))
		if err != nil {
			continue
		}
		m, err := cmac.Sum(hexB(j.Message), c, 16)
		if err == nil {
			cmacs[j.ID] = hex.EncodeToString(m)
		}
	}
	// derive: unsupported by the reference (it stores random per-card keys).
	out["derive"] = nil
	taps := out["taps"].(map[string]any)
	for _, j := range jobs.Taps {
		uid := hexB(j.UID)
		if len(uid) != 7 {
			continue
		}
		c := le3(uint32(j.Counter))
		sv2 := append(append([]byte{0x3c, 0xc3, 0x00, 0x01, 0x00, 0x80}, uid...), c...)
		// The reference implements no MAC window (always the plain SUN).
		var sunC any
		if j.WindowHex == "" {
			sunC = sunMac(hexB(j.K2), sv2)
		}
		taps[j.ID] = map[string]any{"c": sunC}
	}
	verifies := out["verify"].(map[string]any)
	for _, j := range jobs.Verify {
		// Same order of checks as parse_request in lnurlw_request.go.
		baP, err := hex.DecodeString(j.P)
		if err != nil {
			verifies[j.ID] = map[string]any{"ok": false, "stage": "decrypt"}
			continue
		}
		baC, err := hex.DecodeString(j.C)
		if err != nil || len(baP) != 16 || len(baC) != 8 {
			verifies[j.ID] = map[string]any{"ok": false, "stage": "decrypt"}
			continue
		}
		decP, err := refcrypto.Aes_decrypt(hexB(j.K1), baP)
		if err != nil || decP[0] != 0xC7 {
			verifies[j.ID] = map[string]any{"ok": false, "stage": "decrypt"}
			continue
		}
		ok := check_cmac(decP[1:8], decP[8:11], hexB(j.K2), baC)
		ctr := uint32(decP[10])<<16 | uint32(decP[9])<<8 | uint32(decP[8])
		verifies[j.ID] = map[string]any{"ok": ok, "stage": "cmac", "uid": hex.EncodeToString(decP[1:8]), "ctr": ctr}
	}
	return out
}

func main() {
	var jobs Jobs
	if err := json.NewDecoder(os.Stdin).Decode(&jobs); err != nil {
		fmt.Fprintln(os.Stderr, "bad job document:", err)
		os.Exit(2)
	}
	if err := json.NewEncoder(os.Stdout).Encode(run(jobs)); err != nil {
		os.Exit(3)
	}
}
