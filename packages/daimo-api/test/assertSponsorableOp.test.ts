import { DaimoAccountCall, UserOpHex } from "@daimo/common";
import {
  daimoAccountAbi,
  daimoFastCctpV1Address,
  daimoRequestAddress,
  entryPointV07Address,
  erc20Abi,
  getChainConfig,
  swapRouter02Address,
} from "@daimo/contract";
import { TRPCError } from "@trpc/server";
import assert from "node:assert/strict";
import test from "node:test";
import {
  Address,
  Hex,
  encodeFunctionData,
  getAddress,
  numberToHex,
  parseAbi,
} from "viem";

import { assertSponsorableOp } from "../src/api/assertSponsorableOp";

const config = getChainConfig("base");
const usdc = config.tokenAddress;
const sender = "0xd5B79A8b472b941b131a3Eb2f9C4c9E4b0C6DcE9";
const recipient = "0x1682Ae6375C4E4A97e4B583BC394c861A46D8962";
const isDaimoAccount = (a: Address) => a === getAddress(sender);

const erc20 = (dest: Address, name: "transfer" | "approve", to: Address) => ({
  dest,
  value: 0n,
  data: encodeFunctionData({
    abi: erc20Abi,
    functionName: name,
    args: [to, 1n],
  }),
});
const raw = (dest: Address, data: Hex, value = 0n) => ({ dest, value, data });

test("allows every call shape the app sends", () => {
  const removeKey = encodeFunctionData({
    abi: daimoAccountAbi,
    functionName: "removeSigningKey",
    args: [1],
  });
  const batches: DaimoAccountCall[][] = [
    [erc20(usdc, "transfer", recipient)],
    [raw(sender, removeKey)],
    [
      erc20(usdc, "approve", config.notesV2Address),
      raw(config.notesV2Address, "0x311054bd"),
    ],
    [raw(config.notesV1Address, "0x60300b20")],
    [raw(daimoRequestAddress, "0x12345678")],
    [
      erc20(recipient, "approve", swapRouter02Address),
      raw(swapRouter02Address, "0xabcd0123"),
    ],
    [raw(swapRouter02Address, "0xabcd0123", 10n ** 15n)],
  ];
  for (const calls of batches) {
    assert.doesNotThrow(() =>
      assertSponsorableOp(op(batch(calls)), isDaimoAccount, config)
    );
  }
});

test("rejects the nested-EntryPoint paymaster drain", () => {
  const handleOps = "0x765e827f0000" as Hex;
  const execute = encodeFunctionData({
    abi: parseAbi(["function execute(address,uint256,bytes)"]),
    functionName: "execute",
    args: [entryPointV07Address, 0n, handleOps],
  });
  expectReject(op(execute), "unsupported account call");
  expectReject(
    op(batch([raw(entryPointV07Address, handleOps)])),
    "unsupported account call"
  );
});

test("rejects arbitrary targets, spenders, and value", () => {
  const attacker = "0xA2c5a49d32851853B7F254cE750CAC375958a0AE";
  for (const calls of [
    [raw(attacker, "0x")],
    [erc20(attacker, "transfer", recipient)],
    [erc20(usdc, "approve", attacker)],
    [raw(sender, "0x12345678")],
    [raw(config.notesV2Address, "0x311054bd", 1n)],
    [erc20(usdc, "transfer", recipient), raw(attacker, "0x")],
  ]) {
    expectReject(op(batch(calls)), "unsupported account call");
  }
});

test("rejects unknown senders, initCode, and inflated gas", () => {
  const ok = batch([erc20(usdc, "transfer", recipient)]);
  expectReject({ ...op(ok), sender: recipient }, "unknown account");
  expectReject({ ...op(ok), initCode: "0x9406cc61" }, "initCode unsupported");
  expectReject(
    { ...op(ok), preVerificationGas: numberToHex(8_232_699) },
    "gas limit too high"
  );
  expectReject(
    { ...op(ok), callGasLimit: numberToHex(1_200_000) },
    "gas limit too high"
  );
});

test("still blocks FastCCTP", () => {
  expectReject(
    op(batch([raw(daimoFastCctpV1Address, "0x3b5f3d84")])),
    "Cross-chain unsupported. Please withdraw on Base"
  );
});

function expectReject(o: UserOpHex, message: string) {
  assert.throws(
    () => assertSponsorableOp(o, isDaimoAccount, config),
    (e: unknown) =>
      e instanceof TRPCError &&
      e.code === "BAD_REQUEST" &&
      e.message === message
  );
}

function batch(calls: DaimoAccountCall[]) {
  return encodeFunctionData({
    abi: daimoAccountAbi,
    functionName: "executeBatch",
    args: [calls],
  });
}

function op(callData: Hex): UserOpHex {
  return {
    sender,
    nonce: "0x1",
    initCode: "0x",
    callData,
    callGasLimit: numberToHex(300_000),
    verificationGasLimit: numberToHex(700_000),
    preVerificationGas: numberToHex(1_000_000),
    maxFeePerGas: numberToHex(8_855_000),
    maxPriorityFeePerGas: numberToHex(1_000_000),
    paymasterAndData: "0xa9E1CCB08053e4f5daBb506718352389C1547462",
    signature: "0x",
  };
}
