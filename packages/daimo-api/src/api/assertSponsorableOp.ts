import { UserOpHex } from "@daimo/common";
import {
  ChainConfig,
  daimoAccountAbi,
  daimoRequestAddress,
  erc20Abi,
  swapRouter02Address,
} from "@daimo/contract";
import { TRPCError } from "@trpc/server";
import {
  Address,
  Hex,
  decodeFunctionData,
  getAbiItem,
  getAddress,
  getFunctionSelector,
  hexToBigInt,
} from "viem";

import { assertNoFastCctpCalls } from "./assertNoFastCctpCalls";

const executeBatchAbi = getAbiItem({
  abi: daimoAccountAbi,
  name: "executeBatch",
});
const executeBatchSelector = getFunctionSelector(executeBatchAbi);

const selfSelectors: Hex[] = [
  getFunctionSelector(
    getAbiItem({ abi: daimoAccountAbi, name: "addSigningKey" })
  ),
  getFunctionSelector(
    getAbiItem({ abi: daimoAccountAbi, name: "removeSigningKey" })
  ),
];
const transferSelector = getFunctionSelector(
  getAbiItem({ abi: erc20Abi, name: "transfer" })
);
const approveSelector = getFunctionSelector(
  getAbiItem({ abi: erc20Abi, name: "approve" })
);

const swapRouter = getAddress(swapRouter02Address);

// The app always sends 300k / 700k / 1M. Generous caps, well under abuse.
const maxCallGasLimit = 1_000_000n;
const maxVerificationGasLimit = 1_000_000n;
const maxPreVerificationGas = 2_000_000n;

/**
 * Our paymaster sponsors anything submitted by the API's bundler EOA, so the
 * API must only submit ops the app could have built: an existing Daimo account
 * running a batch of known calls. Rejects arbitrary calldata, which was used
 * to call other EntryPoints and drain tx.origin-trusting paymasters.
 */
export function assertSponsorableOp(
  op: UserOpHex,
  isDaimoAccount: (addr: Address) => boolean,
  config: Pick<
    ChainConfig,
    "tokenAddress" | "notesV1Address" | "notesV2Address"
  >
) {
  assertNoFastCctpCalls(op.callData);

  // Daimo contracts the app calls directly, and the only approve() spenders.
  const appContracts: (Address | undefined)[] = [
    config.notesV1Address,
    config.notesV2Address,
    daimoRequestAddress,
    swapRouter,
  ].map((a) => getAddress(a));

  const sender = getAddress(op.sender);
  if (!isDaimoAccount(sender)) reject("unknown account");
  if (op.initCode !== "0x") reject("initCode unsupported");

  if (
    hexToBigInt(op.callGasLimit) > maxCallGasLimit ||
    hexToBigInt(op.verificationGasLimit) > maxVerificationGasLimit ||
    hexToBigInt(op.preVerificationGas) > maxPreVerificationGas
  ) {
    reject("gas limit too high");
  }

  if (op.callData.slice(0, 10).toLowerCase() !== executeBatchSelector) {
    reject("unsupported account call");
  }

  let calls;
  try {
    [calls] = decodeFunctionData({
      abi: [executeBatchAbi],
      data: op.callData,
    }).args;
  } catch (cause) {
    reject("invalid account batch", cause);
  }

  for (const call of calls) {
    const dest = getAddress(call.dest);
    const selector = call.data.slice(0, 10).toLowerCase();

    if (dest === sender) {
      if (call.value === 0n && selfSelectors.includes(selector as Hex)) {
        continue;
      }
    } else if (appContracts.includes(dest)) {
      // Swap router takes value for native-token swaps.
      if (call.value === 0n || dest === swapRouter) {
        continue;
      }
    } else if (call.value === 0n && selector === approveSelector) {
      // Any token: inbound swaps approve the router for the received coin.
      if (appContracts.includes(decodeSpender(call.data))) continue;
    } else if (
      call.value === 0n &&
      selector === transferSelector &&
      dest === getAddress(config.tokenAddress)
    ) {
      continue;
    }
    reject("unsupported account call");
  }
}

function decodeSpender(data: Hex): Address | undefined {
  try {
    const { args } = decodeFunctionData({ abi: erc20Abi, data });
    return getAddress(args?.[0] as Address);
  } catch {
    return undefined;
  }
}

function reject(message: string, cause?: unknown): never {
  throw new TRPCError({ code: "BAD_REQUEST", message, cause });
}
