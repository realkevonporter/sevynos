// SevynOS: Sign in with Apple is an Apple platform service — unavailable, loud.
"use strict";
const { rejectUnsupported } = require("./unsupported.js");
module.exports = { isAvailableAsync: async()=>false, signInAsync:()=>rejectUnsupported("expo-apple-authentication.signInAsync() — Apple service unavailable on SevynOS"), refreshAsync:()=>rejectUnsupported("expo-apple-authentication.refreshAsync()"), signOutAsync:()=>rejectUnsupported("expo-apple-authentication.signOutAsync()"), getCredentialStateAsync: async()=>0, AppleAuthenticationScope:{FULL_NAME:0,EMAIL:1}, AppleAuthenticationCredentialState:{REVOKED:0,AUTHORIZED:1,NOT_FOUND:2,TRANSFERRED:3}, AppleAuthenticationButtonType:{SIGN_IN:0,CONTINUE:1,SIGN_UP:2}, AppleAuthenticationButtonStyle:{WHITE:0,WHITE_OUTLINE:1,BLACK:2} };
