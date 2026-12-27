#!/usr/bin/env node
/**
 * Jest tests for SynatraClient
 * Run with: npm test
 */

import { SynatraClient, SOLANA_TOKEN_ADDRESS, getAta, getPda } from "../SynatraClient.js";
import { asPublicKey } from "../src/core.js";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { MintLayout, MINT_SIZE, TOKEN_PROGRAM_ID } from "@solana/spl-token";

// Test configuration
const RPC_URL = "http://127.0.0.1:8899";
const SOL_POOL_ID = 0; // SOL staking pool (receipt: ySOL)
const USDC_POOL_ID = 1; // USDC staking pool (receipt: yUSD)
const TEST_SOL_AMOUNT = 1000000; // 0.001 SOL in lamports
const TEST_USDC_AMOUNT = 1000000; // 1 USDC in token base units (6 decimals)

describe("SynatraClient", () => {
  describe("Basic Functionality", () => {
    test("Client initialization", () => {
      const keypair = Keypair.generate();
      const client = new SynatraClient(RPC_URL, keypair);

      expect(client.connection).toBeDefined();
      expect(client.programPublicKey).toBeDefined();
      expect(client.priorityFeeMicroLamports).toBe(0);
    });

    test("Constructor parameters", () => {
      const keypair = Keypair.generate();
      const client = new SynatraClient(
        RPC_URL,
        keypair,
        "https://api.synatra.xyz",
        5000
      );

      expect(client.synatraApiUrl).toBe("https://api.synatra.xyz");
      expect(client.priorityFeeMicroLamports).toBe(5000);
    });

    test("Wallet management", () => {
      const keypair = Keypair.generate();
      const keypair2 = Keypair.generate();
      const client = new SynatraClient(RPC_URL, keypair);

      // Test setting wallet
      const wallet = {
        publicKey: keypair2.publicKey,
        signTransaction: async (tx) => {
          tx.partialSign(keypair);
          return tx;
        },
      };
      client.setWallet(wallet);
      expect(client.userPublicKey.equals(keypair2.publicKey)).toBe(true);

      // Test priority fee setting
      client.setPriorityFee(1000);
      expect(client.priorityFeeMicroLamports).toBe(1000);
    });
  });

  describe("Input Validation", () => {
    let client;
    let wallet;

    beforeEach(() => {
      client = new SynatraClient(RPC_URL);
    });

    test("Invalid pool ID validation", () => {
      expect(() => client._validatePoolId(-1)).toThrow("Invalid pool ID");
    });

    test("Invalid amount validation", () => {
      expect(() => client._validateAmount(-100)).toThrow(
        "Amount must be positive"
      );
      expect(() => client._validateAmount(0)).toThrow(
        "Amount must be positive"
      );
    });

    test("Wallet validation", () => {
      expect(() => client._validateWallet()).toThrow("No wallet set");

      // Valid inputs should not throw
      const keypair = Keypair.generate();
      const wallet = {
        publicKey: keypair.publicKey,
        signTransaction: async (tx) => {
          tx.partialSign(keypair);
          return tx;
        },
      };
      client.setWallet(wallet);
      expect(() => client._validateWallet()).not.toThrow();
      expect(() => client._validatePoolId(SOL_POOL_ID)).not.toThrow();
      expect(() => client._validatePoolId(USDC_POOL_ID)).not.toThrow();
      expect(() => client._validateAmount(TEST_SOL_AMOUNT)).not.toThrow();
      expect(() => client._validateAmount(TEST_USDC_AMOUNT)).not.toThrow();
    });

    test("Public key validation rejects integers and oversized Base58 strings (#51)", () => {
      const mint = Keypair.generate().publicKey;
      expect(() => asPublicKey(1_000_000, "destination")).toThrow(TypeError);
      expect(() => asPublicKey(0, "destination")).toThrow(TypeError);
      expect(() => asPublicKey("1".repeat(45), "destination")).toThrow(/32-44/);
      expect(() => getAta(0, mint)).toThrow(TypeError);
      expect(() => getPda(123, "global")).toThrow(TypeError);
    });
  });

  describe("Helper Methods", () => {
    test("Helper methods functionality", () => {
      const keypair = Keypair.generate();
      const client = new SynatraClient(RPC_URL, keypair);

      // Test PDA generation
      const poolPda = client._getPda("test-seed");
      expect(poolPda).toBeDefined();

      // Test pool public key generation for both pools
      const solPoolKey = client._getPoolPublicKey(SOL_POOL_ID);
      expect(solPoolKey).toBeDefined();

      const usdcPoolKey = client._getPoolPublicKey(USDC_POOL_ID);
      expect(usdcPoolKey).toBeDefined();

      // Keys should be different
      expect(solPoolKey.equals(usdcPoolKey)).toBe(false);

      // Test ATA generation
      const mockTokenMint = Keypair.generate().publicKey;
      const ata = client._getAta(keypair.publicKey, mockTokenMint);
      expect(ata).toBeDefined();

      // Test priority fee instruction
      client.setPriorityFee(1000);
      const feeIx = client._addPriorityFee();
      expect(feeIx).toBeDefined();
      expect(feeIx.programId).toBeDefined();
    });
  });

  describe("getClaims Validation", () => {
    test("getClaims without wallet", async () => {
      const client = new SynatraClient(RPC_URL);

      await expect(client.getClaims()).rejects.toThrow("No wallet set");
    });
  });

  describe("Pool Operations", () => {
    test("Pool-specific operations", () => {
      const keypair = Keypair.generate();
      const client = new SynatraClient(RPC_URL, keypair);
      const wallet = {
        publicKey: keypair.publicKey,
        signTransaction: async (tx) => {
          tx.partialSign(keypair);
          return tx;
        },
      };
      client.setWallet(wallet);

      // Test that different pool IDs generate different pool addresses
      const solPoolAddress = client._getPoolPublicKey(SOL_POOL_ID);
      const usdcPoolAddress = client._getPoolPublicKey(USDC_POOL_ID);

      expect(solPoolAddress.equals(usdcPoolAddress)).toBe(false);

      // Test pool-specific PDA generation
      const solClaimPda = client._getPda(`claim-${SOL_POOL_ID}-0`);
      const usdcClaimPda = client._getPda(`claim-${USDC_POOL_ID}-0`);

      expect(solClaimPda.equals(usdcClaimPda)).toBe(false);
    });
  });

  describe("Comprehensive Staking Tests (offline mocked)", () => {
    let testKeypair;
    let testWallet;
    let stakeMint;
    let solReceiptMint;
    let usdcReceiptMint;

    function makeMintAccountInfo(supply) {
      const data = Buffer.alloc(MINT_SIZE);
      MintLayout.encode(
        {
          mintAuthorityOption: 0,
          mintAuthority: PublicKey.default,
          supply: BigInt(supply),
          decimals: 9,
          isInitialized: true,
          freezeAuthorityOption: 0,
          freezeAuthority: PublicKey.default,
        },
        data
      );
      return { data, owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false };
    }

    async function makePoolAccountInfo(client, { id, stakeToken, receiptToken, stakeRate = 105_000, unstakeRate = 104_500, nonce = 7 }) {
      const zeroWindow = { headHour: 0n, buckets: Array(25).fill(0) };
      const data = await client.program.coder.accounts.encode('pool', {
        id: BigInt(id),
        manager: testKeypair.publicKey,
        oracle: testKeypair.publicKey,
        stakeToken,
        receiptToken,
        stakeRate: BigInt(stakeRate),
        unstakeRate: BigInt(unstakeRate),
        receiptMaxSupply: 10_000_000_000n,
        nonce: BigInt(nonce),
        withdrawer: testKeypair.publicKey,
        stakeWindow: zeroWindow,
        unstakeWindow: zeroWindow,
        frozen: false,
      });
      return { data, owner: client.programPublicKey, lamports: 1, executable: false };
    }

    function makeClient() {
      const client = new SynatraClient(RPC_URL, testKeypair, "", 0, false);
      client.setWallet(testWallet);
      return client;
    }

    beforeEach(() => {
      testKeypair = Keypair.generate();
      stakeMint = Keypair.generate().publicKey;
      solReceiptMint = Keypair.generate().publicKey;
      usdcReceiptMint = Keypair.generate().publicKey;
      testWallet = {
        publicKey: testKeypair.publicKey,
        signTransaction: async (tx) => {
          if (tx instanceof VersionedTransaction) {
            tx.sign([testKeypair]);
          } else {
            tx.partialSign(testKeypair);
          }
          return tx;
        },
      };
    });

    test("SOL Pool - fetch pool data & supply (and null when missing)", async () => {
      const client = makeClient();
      const solPoolPda = client._getPoolPublicKey(SOL_POOL_ID);
      const solPoolInfo = await makePoolAccountInfo(client, {
        id: SOL_POOL_ID,
        stakeToken: new PublicKey(SOLANA_TOKEN_ADDRESS),
        receiptToken: solReceiptMint,
        stakeRate: 108_500,
      });
      const solMintInfo = makeMintAccountInfo(555_000_000n);

      client.connection.getAccountInfo = async (key) => {
        if (key.equals(solPoolPda)) return solPoolInfo;
        if (key.equals(solReceiptMint)) return solMintInfo;
        return null;
      };

      const pool = await client.getPool(SOL_POOL_ID);
      expect(pool).not.toBeNull();
      expect(pool.id).toBe(SOL_POOL_ID);
      expect(pool.stakeRate).toBe(108_500);
      expect(pool.receiptToken.equals(solReceiptMint)).toBe(true);

      const supply = await client.getCurrentSupply(SOL_POOL_ID);
      expect(supply).toBe(555_000_000);

      client.connection.getAccountInfo = async () => null;
      await expect(client.getPool(SOL_POOL_ID)).resolves.toBeNull();
    });

    test("USDC Pool - fetch pool data & supply", async () => {
      const client = makeClient();
      const usdcPoolPda = client._getPoolPublicKey(USDC_POOL_ID);
      const usdcPoolInfo = await makePoolAccountInfo(client, {
        id: USDC_POOL_ID,
        stakeToken: stakeMint,
        receiptToken: usdcReceiptMint,
        stakeRate: 102_000,
        unstakeRate: 101_500,
      });
      const usdcMintInfo = makeMintAccountInfo(123_456_789n);

      client.connection.getAccountInfo = async (key) => {
        if (key.equals(usdcPoolPda)) return usdcPoolInfo;
        if (key.equals(usdcReceiptMint)) return usdcMintInfo;
        return null;
      };

      const pool = await client.getPool(USDC_POOL_ID);
      expect(pool).not.toBeNull();
      expect(pool.id).toBe(USDC_POOL_ID);
      expect(pool.stakeRate).toBe(102_000);
      expect(pool.unstakeRate).toBe(101_500);

      const supply = await client.getCurrentSupply(USDC_POOL_ID);
      expect(supply).toBe(123_456_789);
    });

    test("SOL Staking - stake() validates balance/missing pool and broadcasts signed tx", async () => {
      const client = makeClient();

      // Missing pool fails closed
      client.connection.getAccountInfo = async () => null;
      await expect(client.stake(SOL_POOL_ID, 10_000)).rejects.toThrow("Pool not found");

      // Insufficient SOL balance fails closed
      const solPoolInfo = await makePoolAccountInfo(client, {
        id: SOL_POOL_ID,
        stakeToken: new PublicKey(SOLANA_TOKEN_ADDRESS),
        receiptToken: solReceiptMint,
      });
      client.connection.getAccountInfo = async () => solPoolInfo;
      client.connection.getBalance = async () => 500;
      await expect(client.stake(SOL_POOL_ID, 10_000)).rejects.toThrow("Insufficient SOL balance");

      // Happy path confirms signed transaction
      let sentBytes = null;
      client.connection.getBalance = async () => 5_000_000;
      client.connection.getLatestBlockhash = async () => ({
        blockhash: Keypair.generate().publicKey.toBase58(),
        lastValidBlockHeight: 123,
      });
      client.connection.sendRawTransaction = async (raw) => {
        sentBytes = raw;
        return "sig-sol-stake-ok";
      };
      client.connection.confirmTransaction = async () => ({ value: { err: null } });

      const txSignature = await client.stake(SOL_POOL_ID, 10_000);
      expect(txSignature).toBe("sig-sol-stake-ok");
      expect(sentBytes).toBeInstanceOf(Uint8Array);
      expect(sentBytes.length).toBeGreaterThan(0);
    });

    test("USDC Staking - stake() validates token ATA/balance and broadcasts signed tx", async () => {
      const client = makeClient();
      const usdcPoolInfo = await makePoolAccountInfo(client, {
        id: USDC_POOL_ID,
        stakeToken: stakeMint,
        receiptToken: usdcReceiptMint,
      });
      client.connection.getAccountInfo = async () => usdcPoolInfo;

      // Missing ATA
      client.connection.getTokenAccountBalance = async () => {
        throw new Error("could not find account");
      };
      await expect(client.stake(USDC_POOL_ID, 1000)).rejects.toThrow(
        "Token account not found or insufficient balance"
      );

      // Insufficient token balance
      client.connection.getTokenAccountBalance = async () => ({
        value: { amount: "500", decimals: 6 },
      });
      await expect(client.stake(USDC_POOL_ID, 1000)).rejects.toThrow("Insufficient token balance");

      // Happy path
      client.connection.getTokenAccountBalance = async () => ({
        value: { amount: "5000", decimals: 6 },
      });
      client.connection.getLatestBlockhash = async () => ({
        blockhash: Keypair.generate().publicKey.toBase58(),
        lastValidBlockHeight: 456,
      });
      client.connection.sendRawTransaction = async () => "sig-usdc-stake-ok";
      client.connection.confirmTransaction = async () => ({ value: { err: null } });

      const txSignature = await client.stake(USDC_POOL_ID, 1000);
      expect(txSignature).toBe("sig-usdc-stake-ok");
    });

    test("SOL Unstaking - unstake() validates receipt balance and broadcasts signed tx", async () => {
      const client = makeClient();
      const solPoolInfo = await makePoolAccountInfo(client, {
        id: SOL_POOL_ID,
        stakeToken: new PublicKey(SOLANA_TOKEN_ADDRESS),
        receiptToken: solReceiptMint,
      });
      client.connection.getAccountInfo = async () => solPoolInfo;

      client.connection.getTokenAccountBalance = async () => ({
        value: { amount: "100", decimals: 9 },
      });
      await expect(client.unstake(SOL_POOL_ID, 10_000)).rejects.toThrow(
        "Insufficient token balance"
      );

      client.connection.getTokenAccountBalance = async () => ({
        value: { amount: "20000", decimals: 9 },
      });
      client.connection.getLatestBlockhash = async () => ({
        blockhash: Keypair.generate().publicKey.toBase58(),
        lastValidBlockHeight: 789,
      });
      client.connection.sendRawTransaction = async () => "sig-sol-unstake-ok";
      client.connection.confirmTransaction = async () => ({ value: { err: null } });

      const txSignature = await client.unstake(SOL_POOL_ID, 10_000);
      expect(txSignature).toBe("sig-sol-unstake-ok");
    });

    test("USDC Unstaking - unstake() validates missing ATA and broadcasts signed tx", async () => {
      const client = makeClient();
      const usdcPoolInfo = await makePoolAccountInfo(client, {
        id: USDC_POOL_ID,
        stakeToken: stakeMint,
        receiptToken: usdcReceiptMint,
      });
      client.connection.getAccountInfo = async () => usdcPoolInfo;

      client.connection.getTokenAccountBalance = async () => {
        throw new Error("Account not found");
      };
      await expect(client.unstake(USDC_POOL_ID, 1000)).rejects.toThrow(
        "Token account not found or insufficient balance"
      );

      client.connection.getTokenAccountBalance = async () => ({
        value: { amount: "5000", decimals: 6 },
      });
      client.connection.getLatestBlockhash = async () => ({
        blockhash: Keypair.generate().publicKey.toBase58(),
        lastValidBlockHeight: 999,
      });
      client.connection.sendRawTransaction = async () => "sig-usdc-unstake-ok";
      client.connection.confirmTransaction = async () => ({ value: { err: null } });

      const txSignature = await client.unstake(USDC_POOL_ID, 1000);
      expect(txSignature).toBe("sig-usdc-unstake-ok");
    });

    test("Staking input validation - invalid pool ID", async () => {
      const client = new SynatraClient(
        RPC_URL,
        testKeypair,
        undefined,
        0,
        true
      );
      client.setWallet(testWallet);

      await expect(client.stake(-1, 10000)).rejects.toThrow("Invalid pool ID");
    });
  });
});
