const core = require('@actions/core');
const { ApiPromise, WsProvider } = require('@polkadot/api');
const { Keyring } = require('@polkadot/keyring');
const { blake2AsHex, encodeAddress } = require('@polkadot/util-crypto');
const { u8aEq } = require('@polkadot/util');
const fs = require('fs');
const { execSync } = require('child_process');
const axios = require('axios');
const path = require('path');
const { checkSubmitOutcome, findXcmFailure } = require('./outcome');

// Function to download the file if it's a URL
const downloadFile = async (url, outputPath) => {
    console.log(`Downloading file from ${url}...`);
    const response = await axios({
        url,
        method: 'GET',
        responseType: 'arraybuffer',
    });

    fs.writeFileSync(outputPath, response.data);
    console.log(`Downloaded to: ${outputPath}`);
};

// Function to parce subwasm output
function getSpecVersion(chainInfo) {
    try {
        const match = chainInfo.match(/🔥 Core version:\s+([a-zA-Z0-9-]+)-(\d+)/);
        return {
            version: match ? parseInt(match[2]) : null,
            chain: match ? match[1] : null
        };
    } catch (error) {
        console.log("ERROR fetching runtime metadata:", error);
        return { version: null, chain: null };
    }
}

async function main() {
  try {
    // 1. Read inputs
    const targetChainUrl = core.getInput('targetChainUrl');
    const accountSecret = core.getInput('account');
    // `relaychainUrl` is the original name of `governanceChainUrl`, kept as an alias.
    if (core.getInput('governanceChainUrl') && core.getInput('relaychainUrl')) {
      core.setFailed("Set only one of 'governanceChainUrl' and 'relaychainUrl' (deprecated alias).");
      process.exit(1);
    }
    const governanceChainUrl = core.getInput('governanceChainUrl') || core.getInput('relaychainUrl');
    const dryRun = core.getBooleanInput('dryRun');
    const commitHash = core.getInput('commitHash');
    const wsProviderTargetChain = new WsProvider(targetChainUrl);
    const apiTargetChain = await ApiPromise.create({ provider: wsProviderTargetChain });

    let wasmPath = core.getInput('wasmPath');
    let currentRuntimeSpec = null;
    let newRuntimeSpec = null;

    // 2. Get current runtime info via API
    const runtimeVersion = apiTargetChain.runtimeVersion;
    currentRuntimeSpec = {
        version: runtimeVersion.specVersion.toNumber(),
        chain: runtimeVersion.specName.toString()
    };
    console.log(`Current runtime: specName=${currentRuntimeSpec.chain}, specVersion=${currentRuntimeSpec.version}`);

    // 3. Print new runtime info
    try {
        if (wasmPath.startsWith('http')) {
            const filename = path.basename(new URL(wasmPath).pathname);
            wasmPath = path.join(__dirname, filename); // Save in the same directory
            await downloadFile(core.getInput('wasmPath'), wasmPath);
        }
        if (!fs.existsSync(wasmPath)) {
            throw new Error(`WASM file not found: ${wasmPath}`);
        }
        try {
            const wasmInfo = execSync(`subwasm info ${wasmPath}`, { encoding: 'utf-8' });
            console.log("New runtime info:\n", wasmInfo);
            newRuntimeSpec = getSpecVersion(wasmInfo);
        } catch (err) {
          console.warn("Warning: Could not retrieve WASM file info via subwasm. Ensure the tool is installed.", err.message);
        }
    } catch (err) {
        console.log("::error::", err.message);
        process.exit(1);
    }

    // Compare version only if subwasm output is available
    if (currentRuntimeSpec && newRuntimeSpec) {
        console.log("currentRuntimeSpec", currentRuntimeSpec)
        console.log("newRuntimeSpec", newRuntimeSpec)
        if (currentRuntimeSpec.chain === newRuntimeSpec.chain) {
            console.log("Spec Name:", newRuntimeSpec.chain);
        } else {
            console.log(`::error:: Invalid spec name for new runtime, expected: '${currentRuntimeSpec.chain}', got: '${newRuntimeSpec.chain}'`);
            process.exit(1);
        }
        if (currentRuntimeSpec.version < newRuntimeSpec.version) {
            console.log(`Spec Version: ${currentRuntimeSpec.version} -> ${newRuntimeSpec.version}`);
        } else {
            console.log(`::error:: Invalid version, new version should be greater: old: ${currentRuntimeSpec.version}, new: ${newRuntimeSpec.version}`);
            process.exit(1);
        }
    }



    // 4. Load WASM code (from URL or local file)
    let wasmCode;
    console.log("Reading WASM file...");
    wasmCode = fs.readFileSync(wasmPath);

    // 5. Compute code hash for the runtime upgrade
    const codeHash = blake2AsHex(wasmCode);
    console.log(`New runtime code hash: ${codeHash}`);

    // 6. Connect to manager chain API (for account queries, etc.): the governance chain if one is
    // given (the upgrade is then authorized via XCM), otherwise the target chain itself.
    let apiManager;
    if (governanceChainUrl) {
        const provider = new WsProvider(governanceChainUrl);
        apiManager = await ApiPromise.create({ provider });
    } else {
        apiManager = apiTargetChain;
    }

    let account;
    let isProxySudo = false;
    let sudoKey;
    if (accountSecret) {
        // 7. Load account from secret/mnemonic
        const keyring = new Keyring({ type: 'sr25519' });
        account = keyring.addFromUri(accountSecret);
        console.log(`Using account: ${account.address}`);

        // 8. Check if the account is the sudo key.
        // Compare pubkeys (not SS58 strings) so that chains with a non-default SS58 prefix (e.g. 0 on Polkadot Asset Hub) still match the keyring's substrate-generic address (prefix 42).
        const sudoKeyOpt = await apiManager.query.sudo.key();
        if (sudoKeyOpt.isNone) {
          core.setFailed("Sudo key is not set on the chain (sudo pallet may have been removed).");
          process.exit(1);
        }
        const sudoKeyRaw = sudoKeyOpt.unwrap();
        sudoKey = encodeAddress(sudoKeyRaw.toU8a(), 42);
        console.log(`Sudo key on chain: ${sudoKey}`);
        const isSudo = u8aEq(account.publicKey, sudoKeyRaw.toU8a());
        console.log(`Is account sudo: ${isSudo}`);

        // 9. If not sudo, check if account is proxy for sudo
        if (!isSudo) {
          const proxies = await apiManager.query.proxy.proxies(sudoKey);
          // proxies returns a tuple: [proxyList, deposit]
          if (proxies[0].length > 0) {
            for (const proxy of proxies[0]) {
              if (u8aEq(proxy.delegate.toU8a(), account.publicKey)) {
                isProxySudo = true;
                break;
              }
            }
          }
          console.log(`Is account proxy for sudo: ${isProxySudo}`);
        }

        // 10. If neither sudo nor proxy, fail.
        if (!isSudo && !isProxySudo) {
          core.setFailed("Key does not have permission to update the runtime (not sudo or proxy for sudo).");
          process.exit(1);
        }

        // 11. Check if account has sufficient balance for the fee
        const { data: balance } = await apiManager.query.system.account(account.address);
        const existentialDeposit = parseInt(apiManager.consts.balances.existentialDeposit);
        const estimatedTxFee = parseInt(apiManager.consts.transactionPayment?.defaultTransactionByteFee) || 1000000000;
        if (balance.free < (estimatedTxFee + existentialDeposit)) {
            console.log(`balance.free: ${balance.free}`);
            console.log(`estimatedTxFee + existentialDeposit: ${(estimatedTxFee + existentialDeposit)}`);
            console.log("::error:: Account has insufficient balance for transaction");
            process.exit(1);
        }
    } else {
        account = false;
        console.log("::warning:: Account is not set");
    }

    // 12. Check if there is already an authorized upgrade in progress
    let submitUpgradeCall = true;
    let sentMessageId = null; // set if the authorize call was sent to the target chain via XCM
    const targetChainEvents = [];
    const authorizedUpgrade = await apiTargetChain.query.system.authorizedUpgrade();
    if (authorizedUpgrade.isSome) {
      if (authorizedUpgrade.unwrap().codeHash.toString() === codeHash){
        console.log("Upgrade call already submitted, skipping...");
        submitUpgradeCall = false;
      } else {
        console.log(`Already submitted runtime hash: ${authorizedUpgrade.unwrap().codeHash.toString()}`);
        console.log(`Our hash: ${codeHash}`);
        console.log("::error:: Another runtime is already waiting to be applied");
        process.exit(1);
      }
    }

    if (submitUpgradeCall) {
        // 13. Build the authorizeUpgrade extrinsic
        let upgradeCall = apiManager.tx.system.authorizeUpgrade(codeHash);

        // 14. If a governance chain is given, wrap the call in an XCM envelope sent from there.
        // The governance chain is either the relay chain or a sibling parachain such as Asset Hub
        // (e.g. a para whose XCM config only lets its GovernanceLocation act as Root).
        if (governanceChainUrl) {
          const paraid = await apiTargetChain.query.parachainInfo.parachainId();
          const fromSibling = !!apiManager.query.parachainInfo;
          if (fromSibling) {
            const governanceParaId = await apiManager.query.parachainInfo.parachainId();
            if (governanceParaId.eq(paraid)) {
              core.setFailed("governanceChainUrl points at the target chain; leave it empty to use the target chain's own sudo.");
              process.exit(1);
            }
            console.log(`Wrapping the call in an XCM envelope sent from sibling parachain ${governanceParaId} to parachain ${paraid}...`);
          } else {
            console.log(`Wrapping the call in an XCM envelope sent from the relay chain to parachain ${paraid}...`);
          }
          const xcmPallet = apiManager.tx.xcmPallet || apiManager.tx.polkadotXcm;
          if (!xcmPallet) {
            core.setFailed("Governance chain has neither an xcmPallet nor a polkadotXcm pallet to send the upgrade XCM with.");
            process.exit(1);
          }
          // Encode the call and query its weight with the target chain's metadata: it is executed there.
          const targetCall = apiTargetChain.tx.system.authorizeUpgrade(codeHash);
          const upgradeCallInfo =
            await apiTargetChain.call.transactionPaymentCallApi.queryCallInfo(
              targetCall.method,
              targetCall.method.toU8a().length
            );
          const dest = { V4: { parents: fromSibling ? 1 : 0, interior: { X1: [{ Parachain: paraid }] } } };
          const message = {
            V4: [
                  {
                    UnpaidExecution: {
                      weightLimit: 'Unlimited',
                      checkOrigin: null,
                    },
                  },
                  {
                    Transact: {
                      originKind: 'Superuser',
                      requireWeightAtMost: upgradeCallInfo.weight,
                      call: {
                        encoded: targetCall.method.toHex(),
                      },
                    },
                  },
               ]
            };
          upgradeCall = xcmPallet.send(dest, message);
          console.log(`upgradeCall: ${upgradeCall.method.toHex()}`);
        }

        // 15a. Sudo-wrap the upgrade call. The remark must be batched *outside* this
        // wrap because system.remarkWithEvent does ensure_signed(origin) and would
        // fail BadOrigin if dispatched as Root by sudo via utility.batchAll.
        console.log("Wrapping the call in sudo...");
        upgradeCall = apiManager.tx.sudo.sudo(upgradeCall);
        console.log(`upgradeCall: ${upgradeCall.method.toHex()}`);

        // 15b. If a commit hash is provided, batch the sudo-wrapped upgrade with a
        // signed-origin remarkWithEvent for on-chain audit visibility.
        if (commitHash) {
          console.log(`Batching with system.remarkWithEvent for commit ${commitHash}`);
          const remarkCall = apiManager.tx.system.remarkWithEvent(commitHash);
          upgradeCall = apiManager.tx.utility.batchAll([remarkCall, upgradeCall]);
          console.log(`upgradeCall: ${upgradeCall.method.toHex()}`);
        }

        if (isProxySudo) {
          console.log("Wrapping the call in proxy...");
          // Wrap the call in a proxy call: note that proxyType is set to null (i.e. any)
          upgradeCall = apiManager.tx.proxy.proxy(sudoKey, null, upgradeCall);
          console.log(`upgradeCall: ${upgradeCall.method.toHex()}`);
        }
        if (!account){
            console.log(`::notice:: No account key is provided. Please run the following transaction and restart the job to finish the upgrade.
                Submit on: ${governanceChainUrl || targetChainUrl}
                Call: system.authorizeUpgrade(${codeHash})
                Encoded call: ${upgradeCall.method.toHex()}`);
            process.exit(1);
        } else if (dryRun) {
            console.log("DRY RUN: Skip submitting authorizeUpgrade extrinsic...");
        } else {
            // 16a. When going via XCM, start collecting target chain events before submitting, so
            // the block that processes our message can't be missed (checked in step 17).
            if (governanceChainUrl) {
              await apiTargetChain.rpc.chain.subscribeNewHeads(async (header) => {
                try {
                  const events = await (await apiTargetChain.at(header.hash)).query.system.events();
                  targetChainEvents.push(...events);
                } catch (err) {
                  console.log(`::warning:: Could not read events of target block #${header.number}: ${err.message}`);
                }
              });
            }
            // 16b. Submit RPC call 1: authorizeUpgrade.
            console.log("Submitting authorizeUpgrade extrinsic...");
            await new Promise(async (resolve, reject) => {
              const unsub = await upgradeCall.signAndSend(account, (result) => {
                // polkadot.js swallows errors thrown in this callback, which would leave the
                // promise pending forever: reject explicitly instead.
                try {
                  console.log(`Current status: ${result.status}`);
                  if (result.status.isInBlock || result.status.isFinalized) {
                    console.log(`Extrinsic included in block: ${result.status}`);
                    unsub();
                    const outcome = checkSubmitOutcome(apiManager.registry, result.events);
                    if (outcome.error) {
                      reject(new Error(`authorizeUpgrade extrinsic did not succeed: ${outcome.error}`));
                      return;
                    }
                    sentMessageId = outcome.messageId;
                    if (sentMessageId) console.log(`XCM sent, message id: ${sentMessageId}`);
                    resolve();
                  }
                } catch (err) {
                  reject(err);
                }
              }).catch(reject);
            });
        }
    }
    if (dryRun) {
        console.log("DRY RUN: Skip submitting applyAuthorizedUpgrade extrinsic (unsigned)...");
    } else {
        // 17. Verify that authorizeUpgrade was successful by checking system.authorizedUpgrade.
        console.log("Waiting 5m for chain to receive AuthorizedUpgrade event");
        for (let i = 0; i < 150; i++) {
            await new Promise(resolve => setTimeout(resolve, 2000)); // Sleep for 2 seconds
            if (sentMessageId) {
              const failure = findXcmFailure(targetChainEvents, sentMessageId);
              if (failure) {
                core.setFailed(`Target chain did not execute the authorizeUpgrade XCM (message ${sentMessageId}): ${failure}`);
                process.exit(1);
              }
            }
            const authorizedUpgrade = await apiTargetChain.query.system.authorizedUpgrade();
            if (authorizedUpgrade.isSome) {
                if (authorizedUpgrade.unwrap().codeHash.toString() === codeHash){
                    console.log("authorizeUpgrade RPC call successful.");
                    break;
                } else {
                  console.log(`authorizedUpgrade.unwrap().codeHash: ${authorizedUpgrade.unwrap().codeHash.toString()}`);
                  console.log(`codeHash: ${codeHash}`);
                  core.setFailed("First RPC call failed: system.authorizedUpgrade did not match expected code hash.");
                  process.exit(1);
                }
            }
            if (i === 149) {
              core.setFailed("Timeout, chain did not receive system.authorizedUpgrade message");
              process.exit(1);
            }
        }

        // 18. Submit RPC call 2: applyAuthorizedUpgrade (unsigned) via target chain.
        console.log("Submitting applyAuthorizedUpgrade extrinsic (unsigned)...");
        const applyUpgradeCall = apiTargetChain.tx.system.applyAuthorizedUpgrade(`0x${wasmCode.toString("hex")}`);
        // Note: .send() here is used to broadcast an unsigned extrinsic.
        await new Promise(async (resolve, reject) => {
          const unsub = await applyUpgradeCall.send(({ status }) => {
            console.log(`applyAuthorizedUpgrade status: ${status}`);
            if (status.isFinalized) {
              console.log(`applyAuthorizedUpgrade finalized in block: ${status.asFinalized.toString()}`);
              unsub();
              resolve();
            }
          }).catch(reject);
        });

        console.log("Runtime upgrade successfully submitted.");
    }
    process.exit(0);
  } catch (error) {
    core.setFailed(`Action failed: ${error.message}`);
    process.exit(1);
  }
}

main();
