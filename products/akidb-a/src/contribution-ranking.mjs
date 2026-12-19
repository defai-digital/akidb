// Licensed under the Apache License, Version 2.0.

export function compareKeys(left, right) {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
}

function magnitude(value) {
  return value < 0n ? -value : value;
}

function compareParts(left, right, preferVisible = false) {
  const leftMagnitude = magnitude(left.contribution);
  const rightMagnitude = magnitude(right.contribution);

  if (leftMagnitude !== rightMagnitude) {
    return leftMagnitude > rightMagnitude ? -1 : 1;
  }

  // A residual correction can erase one of two equally strong leaders.
  // A drill path needs the visible one even when only one cell fits.
  if (preferVisible && (left.rounded === 0n) !== (right.rounded === 0n)) return left.rounded ? -1 : 1;
  return compareKeys(left.key[0], right.key[0]);
}

function shareOf(portion, total) {
  if (total === 0n) return null;

  const share = Number(portion) / Number(total);
  return share === 0 ? 0 : share;
}

// Keep only the requested leaders. The planner caps this list at ten.
function selectTop(parts, limit, compare) {
  const selected = [];
  for (const part of parts) {
    let low = 0;
    let high = selected.length;
    if (high === limit && compare(part, selected[high - 1]) >= 0) continue;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compare(part, selected[middle]) < 0) high = middle;
      else low = middle + 1;
    }
    selected.splice(low, 0, part);
    if (selected.length > limit) selected.pop();
  }
  return selected;
}

export function rankContributions(parts, total, target, format, limit, preferVisible = false, leadingMagnitude) {
  const truncated = limit !== undefined && limit < parts.length;
  const compare = preferVisible ? (a, b) => compareParts(a, b, true) : compareParts;
  const ranked = truncated ? selectTop(parts, limit, compare) : parts.toSorted(compare);

  const contributions = [];
  let selectedRounded = 0n;
  let selectedContribution = 0n;

  for (const part of ranked) {
    contributions.push({
      key: part.key,
      difference: format(part.rounded),
      share: shareOf(part.contribution, total),
    });

    if (truncated) {
      selectedRounded += part.rounded;
      selectedContribution += part.contribution;
    }
  }

  const result = { contributions };
  if (leadingMagnitude && ranked.length) result.leading_magnitude = leadingMagnitude(ranked[0]);
  if (preferVisible && ranked[0]?.rounded === 0n && ranked[0].contribution !== 0n) {
    result.leaderBelowPrecision = true;
  }

  // Subtract in both exact spaces. Display rounding can hide a nonzero share.
  if (truncated) {
    const omittedRounded = target - selectedRounded;
    const omittedContribution = total - selectedContribution;

    result.remainder = {
      omitted_groups: parts.length - ranked.length,
      difference: format(omittedRounded),
      share: shareOf(omittedContribution, total),
    };
  }

  return result;
}
