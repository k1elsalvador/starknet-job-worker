// REFERENCE for the kiosk: SNIP-9 v2 "outside execution" signing. The kiosk signs this typed data (with the ACCOUNT
// key, index 1); the worker submits it via account.execute_from_outside_v2 and pays the gas. Do not "improve" it.
// Verified on Starknet mainnet with the kiosk-derived OZ v1.0.0 account (tools/convert-probe/outside-test.mjs).
import { ec, num, shortString, typedData } from "starknet";

export const ANY_CALLER = "0x414e595f43414c4c4552"; // shortstring 'ANY_CALLER'
export const OUTSIDE_TYPES = {
  StarknetDomain: [
    { name: "name", type: "shortstring" }, { name: "version", type: "shortstring" },
    { name: "chainId", type: "shortstring" }, { name: "revision", type: "shortstring" },
  ],
  OutsideExecution: [
    { name: "Caller", type: "ContractAddress" }, { name: "Nonce", type: "felt" },
    { name: "Execute After", type: "u128" }, { name: "Execute Before", type: "u128" }, { name: "Calls", type: "Call*" },
  ],
  Call: [{ name: "To", type: "ContractAddress" }, { name: "Selector", type: "selector" }, { name: "Calldata", type: "felt*" }],
};

// calls: [{ to, selector (hex felt), calldata: [hex felt...] }]   chain: 'SN_MAIN' | 'SN_SEPOLIA'
export const outsideTypedData = (chain, { caller = ANY_CALLER, nonce, executeAfter, executeBefore, calls }) => ({
  types: OUTSIDE_TYPES,
  primaryType: "OutsideExecution",
  domain: { name: "Account.execute_from_outside", version: "2", chainId: chain, revision: "1" },
  message: {
    Caller: caller, Nonce: nonce, "Execute After": executeAfter, "Execute Before": executeBefore,
    Calls: calls.map((c) => ({ To: c.to, Selector: c.selector, Calldata: c.calldata })),
  },
});
export const outsideHash = (account, td) => typedData.getMessageHash(td, account);
export const signOutside = (accountPrivateKey, account, td) => {
  const s = ec.starkCurve.sign(num.toHex(BigInt(outsideHash(account, td))), accountPrivateKey);
  return { r: num.toHex(s.r), s: num.toHex(s.s) };
};
