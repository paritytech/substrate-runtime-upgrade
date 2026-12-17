// Turn on-chain events into a pass/fail verdict, so the action fails fast with the real
// reason instead of timing out while waiting for `system.authorizedUpgrade`.

const XCM_PALLETS = ['xcmPallet', 'polkadotXcm'];

function formatDispatchError(registry, err) {
  if (err.isModule) {
    const { section, name, docs } = registry.findMetaError(err.asModule);
    return `${section}.${name}${docs.length ? ` (${docs.join(' ')})` : ''}`;
  }
  return err.toString();
}

/**
 * Check the events of the submitted authorizeUpgrade extrinsic on the chain it was sent to.
 * `sudo.sudo` and `proxy.proxy` succeed even when the call they wrap fails, so their result
 * events have to be checked as well as `system.ExtrinsicFailed`.
 *
 * Returns `{ error }` on failure, otherwise `{ messageId }` of the XCM sent (null if none).
 */
function checkSubmitOutcome(registry, events) {
  let messageId = null;
  for (const { event } of events) {
    const { section, method, data } = event;
    if (section === 'system' && method === 'ExtrinsicFailed') {
      return { error: `extrinsic failed: ${formatDispatchError(registry, data.dispatchError)}` };
    }
    if (section === 'sudo' && method === 'Sudid' && data.sudoResult.isErr) {
      return { error: `sudo call failed: ${formatDispatchError(registry, data.sudoResult.asErr)}` };
    }
    if (section === 'proxy' && method === 'ProxyExecuted' && data.result.isErr) {
      return { error: `proxy call failed: ${formatDispatchError(registry, data.result.asErr)}` };
    }
    // Older pallet-xcm versions emit `Sent` without a message id.
    if (XCM_PALLETS.includes(section) && method === 'Sent' && data.messageId) {
      messageId = data.messageId.toHex();
    }
  }
  return { messageId };
}

/**
 * Look through target chain events for the verdict on our XCM. The message queue reports the
 * message's topic as its id, which pallet-xcm sets to the `messageId` of the `Sent` event.
 *
 * Returns a description of the failure, or null if none was seen.
 */
function findXcmFailure(events, messageId) {
  let xcmError = null;
  let failure = null;
  for (const { event } of events) {
    const { section, method, data } = event;
    if (XCM_PALLETS.includes(section) && method === 'ProcessXcmError' && data.messageId && data.messageId.toHex() === messageId) {
      xcmError = data.error.toString();
    }
    // Not every messageQueue event carries an id (e.g. `PageReaped`).
    if (section !== 'messageQueue' || !data.id || data.id.toHex() !== messageId) continue;
    if (method === 'Processed' && data.success.isFalse) {
      failure = 'XCM execution failed';
    } else if (method === 'ProcessingFailed' && !data.error.isYield) {
      failure = `message processing failed (${data.error.toString()})`;
    } else if (method === 'OverweightEnqueued') {
      failure = 'message is overweight and was parked in the queue (needs messageQueue.executeOverweight)';
    }
  }
  if (!failure) return null;
  return xcmError ? `${failure}: ${xcmError}` : failure;
}

module.exports = { checkSubmitOutcome, findXcmFailure };
