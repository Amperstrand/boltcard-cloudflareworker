package main

import (
	"crypto/aes"
	"crypto/cipher"
)

func aesNew(key []byte) (cipher.Block, error) {
	if len(key) != 16 {
		return nil, errBadKey
	}
	return aes.NewCipher(key)
}

type keyError string

func (e keyError) Error() string { return string(e) }

const errBadKey = keyError("crypto/aes: invalid key length")

func le3(counter uint32) []byte {
	return []byte{byte(counter), byte(counter >> 8), byte(counter >> 16)}
}
