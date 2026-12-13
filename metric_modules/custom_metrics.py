from __future__ import annotations

import math
from collections import deque

from .stanza_conllu import parse_conllu


def get_valid_node_info(sent_tokens: list[list[str]]) -> tuple[int, list[int]]:
    n_total = len(sent_tokens)
    if n_total <= 1:
        return 0, []

    id_to_idx = {int(token[0]): i for i, token in enumerate(sent_tokens)}
    root_idx = next((i for i, token in enumerate(sent_tokens) if int(token[6]) == 0), None)
    if root_idx is None:
        return 0, []

    children = [[] for _ in range(n_total)]
    for i, token in enumerate(sent_tokens):
        head = int(token[6])
        if head != 0 and head in id_to_idx:
            children[id_to_idx[head]].append(i)

    depths = [-1] * n_total
    depths[root_idx] = 0
    queue = deque([root_idx])
    while queue:
        current = queue.popleft()
        for child in children[current]:
            if depths[child] == -1:
                depths[child] = depths[current] + 1
                queue.append(child)

    valid_indices = [
        i for i, token in enumerate(sent_tokens)
        if token[3] not in ("PUNCT", "SYM", "X") and depths[i] != -1
    ]
    valid_depths = [depths[i] for i in valid_indices]
    return len(valid_indices), valid_depths


def compute_alpha_deplength(n_valid: int, valid_depths: list[int]) -> float:
    if n_valid <= 1:
        return 0.0
    sum_depth = sum(depth for depth in valid_depths if depth > 0)
    mhl = sum_depth / (n_valid - 1)
    return (n_valid - 1) / mhl if mhl > 0 else 0.0


def compute_mhdd(n_valid: int, valid_depths: list[int]) -> float:
    if n_valid <= 1:
        return 0.0
    maxhl = max(valid_depths) + 1 if valid_depths else 0
    return (n_valid - 1) / maxhl if maxhl > 0 else 0.0


def compute_mdd(sent_tokens: list[list[str]]) -> float:
    valid_tokens = [token for token in sent_tokens if token[3] not in ("PUNCT", "SYM", "X")]
    total_dist = 0
    n_rel = 0
    for token in valid_tokens:
        head = int(token[6])
        if head == 0:
            continue
        idx = int(token[0])
        total_dist += abs(idx - head)
        n_rel += 1
    if n_rel == 0:
        return 0.0
    return total_dist / n_rel


def compute_ndd(mdd: float, root_distance: int, sentence_length: int) -> float:
    if mdd <= 0 or root_distance <= 0 or sentence_length <= 0:
        return 0.0
    denominator = math.sqrt(root_distance * sentence_length)
    if denominator == 0:
        return 0.0
    return abs(math.log(mdd / denominator))


_EXCLUDED_UPOS = frozenset(("PUNCT", "SYM", "X"))


def compute_custom_metrics(conllu_str: str) -> dict[str, float]:
    """Single-pass fused computation of MHDD, AlphaDepLength, MDD, and NDD."""
    sentences = parse_conllu(conllu_str)
    alpha_sum = 0.0
    alpha_count = 0
    mhdd_sum = 0.0
    mhdd_count = 0
    mdd_sum = 0.0
    mdd_count = 0
    ndd_sum = 0.0
    ndd_count = 0
    excluded = _EXCLUDED_UPOS
    sqrt = math.sqrt
    log = math.log

    for sent in sentences:
        n_total = len(sent)
        if n_total <= 1:
            continue

        ids: list[int] = [0] * n_total
        heads: list[int] = [0] * n_total
        is_valid: list[bool] = [False] * n_total
        id_to_idx: dict[int, int] = {}

        valid_count = 0
        root_idx = -1
        root_distance = 0
        n_rel = 0
        total_dist = 0

        for i, token in enumerate(sent):
            tid = int(token[0])
            head = int(token[6])
            valid = token[3] not in excluded
            ids[i] = tid
            heads[i] = head
            is_valid[i] = valid
            id_to_idx[tid] = i
            if head == 0 and root_idx == -1:
                root_idx = i
            if valid:
                valid_count += 1
                if head == 0:
                    if root_distance == 0:
                        root_distance = tid
                else:
                    n_rel += 1
                    total_dist += abs(tid - head)

        if valid_count <= 1 or root_distance == 0 or root_idx == -1:
            continue

        # Single-pass BFS using flat list queue for tree depths.
        children: list[list[int]] = [[] for _ in range(n_total)]
        for i in range(n_total):
            h = heads[i]
            if h != 0:
                parent_idx = id_to_idx.get(h)
                if parent_idx is not None:
                    children[parent_idx].append(i)

        depths = [-1] * n_total
        depths[root_idx] = 0
        queue = [root_idx]
        q_head = 0
        while q_head < len(queue):
            curr = queue[q_head]
            q_head += 1
            next_depth = depths[curr] + 1
            for child in children[curr]:
                if depths[child] == -1:
                    depths[child] = next_depth
                    queue.append(child)

        n_valid_bfs = 0
        sum_depth = 0
        max_depth = -1
        for i in range(n_total):
            d = depths[i]
            if is_valid[i] and d != -1:
                n_valid_bfs += 1
                if d > 0:
                    sum_depth += d
                if d > max_depth:
                    max_depth = d

        if n_valid_bfs > 1:
            if sum_depth > 0:
                n_minus_1 = n_valid_bfs - 1
                alpha = (n_minus_1 * n_minus_1) / sum_depth
                if alpha > 0.0:
                    alpha_sum += alpha
                    alpha_count += 1
            if max_depth >= 0:
                mhdd = (n_valid_bfs - 1) / (max_depth + 1)
                if mhdd > 0.0:
                    mhdd_sum += mhdd
                    mhdd_count += 1

        if n_rel > 0:
            mdd = total_dist / n_rel
            if mdd > 0.0:
                mdd_sum += mdd
                mdd_count += 1
                denom = sqrt(root_distance * n_rel)
                if denom > 0.0:
                    ndd = abs(log(mdd / denom))
                    if ndd > 0.0:
                        ndd_sum += ndd
                        ndd_count += 1

    return {
        "MHDD": round(mhdd_sum / mhdd_count, 4) if mhdd_count else 0.0,
        "AlphaDepLength": round(alpha_sum / alpha_count, 4) if alpha_count else 0.0,
        "MDD": round(mdd_sum / mdd_count, 4) if mdd_count else 0.0,
        "NDD": round(ndd_sum / ndd_count, 4) if ndd_count else 0.0,
    }