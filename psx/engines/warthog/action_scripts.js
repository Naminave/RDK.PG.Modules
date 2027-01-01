export function decodeActionScripts(overlayBytes, profile, actorType) {
  const actor = profile?.actor_types?.[String(actorType)];
  if (!actor) throw new RangeError(`No action table for actor type ${actorType}.`);
  if (!(overlayBytes instanceof Uint8Array)) throw new TypeError('GAME.OVL bytes are required.');

  const overlayBase = Number.parseInt(profile.source_overlay_vma, 16);
  const tableAddress = Number.parseInt(actor.action_table_vma, 16);
  const count = actor.action_count;
  if (!Number.isSafeInteger(overlayBase) || !Number.isSafeInteger(tableAddress)
    || !Number.isSafeInteger(count) || count < 1) {
    throw new TypeError(`Invalid action-table metadata for actor type ${actorType}.`);
  }

  const view = new DataView(overlayBytes.buffer, overlayBytes.byteOffset, overlayBytes.byteLength);
  const tableOffset = tableAddress - overlayBase;
  if (tableOffset < 0 || tableOffset + count * 4 > overlayBytes.length) {
    throw new RangeError(`Action table is outside GAME.OVL for actor type ${actorType}.`);
  }

  return Array.from({ length: count }, (_, actionId) => {
    const pointer = view.getUint32(tableOffset + actionId * 4, true);
    const scriptOffset = pointer - overlayBase;
    if (scriptOffset < 0 || scriptOffset + 2 > overlayBytes.length) {
      throw new RangeError(`Action A${actionId} pointer is outside GAME.OVL.`);
    }

    const commands = [];
    const poseRanges = [];
    let pendingStart = null;
    let terminated = false;
    for (let offset = scriptOffset; offset + 2 <= overlayBytes.length && commands.length < 4096; offset += 2) {
      const word = view.getUint16(offset, true);
      const opcode = word >>> 10;
      const argument = word & 0x3ff;
      commands.push({ opcode, argument });
      if (opcode === 1) {
        poseRanges.push({ start: argument, end: argument });
        pendingStart = null;
      } else if (opcode === 2) {
        pendingStart = argument;
      } else if (opcode === 3 && pendingStart !== null) {
        poseRanges.push({ start: pendingStart, end: argument });
        pendingStart = null;
      }
      if (opcode === 0 && argument === 0) {
        terminated = true;
        break;
      }
    }
    if (!terminated) throw new RangeError(`Action A${actionId} has no script terminator in GAME.OVL.`);

    const durationTicks = poseRanges.reduce(
      (total, range) => total + Math.abs(range.end - range.start) + 1,
      0,
    );
    return {
      actionId,
      pointer,
      commands,
      poseRanges,
      durationTicks: Math.max(1, durationTicks),
    };
  });
}
