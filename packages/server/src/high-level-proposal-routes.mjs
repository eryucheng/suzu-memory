import {
  normalizeHighLevelProposalType,
  REVOCABLE_HIGH_LEVEL_PROPOSAL_TYPES,
} from "@suzu-memory/service";

const RESOLVE_REVOCABLE_PROPOSAL_TYPES = new Set(
  REVOCABLE_HIGH_LEVEL_PROPOSAL_TYPES.filter((type) => type !== "relation"),
);

function highLevelProposalPath(pathname, suffix = "") {
  const pattern = suffix
    ? new RegExp(`^/v1/high-level-proposals/([^/]+)/([^/]+)/${suffix}$`, "u")
    : /^\/v1\/high-level-proposals\/([^/]+)\/([^/]+)$/u;
  const match = pathname.match(pattern);
  return match ? {
    type: decodeURIComponent(match[1]),
    id: decodeURIComponent(match[2]),
  } : null;
}

function reviewConsoleProposalPath(pathname) {
  const match = pathname.match(/^\/v1\/review-console\/proposals\/([^/]+)\/([^/]+)$/u);
  return match ? {
    type: decodeURIComponent(match[1]),
    id: decodeURIComponent(match[2]),
  } : null;
}

export async function handleHighLevelProposalRoute({
  method,
  url,
  request,
  response,
  memory,
  bodyLimit,
  clean,
  list,
  integer,
  readJson,
  success,
  failure,
}) {
  if (method === "GET" && url.pathname === "/v1/high-level-proposals") {
    success(response, memory.listHighLevelProposals({
      types: url.searchParams.has("type") ? list(url.searchParams.get("type")) : undefined,
      reviewStates: url.searchParams.has("state") ? list(url.searchParams.get("state")) : ["pending"],
      limit: integer(url.searchParams.get("limit"), 100, 500),
      offset: integer(url.searchParams.get("offset"), 0, Number.MAX_SAFE_INTEGER),
    }));
    return true;
  }
  if (method === "GET" && url.pathname === "/v1/review-console") {
    success(response, memory.reviewConsoleOverview({
      types: url.searchParams.has("type") ? list(url.searchParams.get("type")) : undefined,
      reviewStates: url.searchParams.has("state") ? list(url.searchParams.get("state")) : ["pending"],
      limit: integer(url.searchParams.get("limit"), 100, 500),
      offset: integer(url.searchParams.get("offset"), 0, Number.MAX_SAFE_INTEGER),
      now: url.searchParams.get("now") || undefined,
    }));
    return true;
  }
  const reviewConsoleProposal = reviewConsoleProposalPath(url.pathname);
  if (method === "GET" && reviewConsoleProposal) {
    const data = memory.getReviewConsoleProposal(
      reviewConsoleProposal.type,
      reviewConsoleProposal.id,
    );
    if (!data) failure(response, 404, "PROPOSAL_NOT_FOUND", "Review proposal was not found.");
    else success(response, data);
    return true;
  }
  const highLevelResolution = highLevelProposalPath(url.pathname, "resolve");
  if (method === "POST" && highLevelResolution) {
    const body = await readJson(request, bodyLimit);
    success(response, memory.resolveHighLevelProposal(
      highLevelResolution.type,
      highLevelResolution.id,
      { action: body.action, actor: body.actor, reason: body.reason },
    ));
    return true;
  }
  const highLevelRevocation = highLevelProposalPath(url.pathname, "revoke");
  if (method === "POST" && highLevelRevocation) {
    const type = normalizeHighLevelProposalType(highLevelRevocation.type);
    const { id } = highLevelRevocation;
    if (RESOLVE_REVOCABLE_PROPOSAL_TYPES.has(type)) {
      const detail = memory.getReviewConsoleProposal(type, id);
      if (!detail?.permissions?.canRevoke) {
        failure(response, 400, "UNSUPPORTED_REVOCATION", `This ${type} proposal has no result it can withdraw.`);
        return true;
      }
      const body = await readJson(request, bodyLimit);
      if (type === "state-promotion" && !clean(body.reason)) {
        failure(response, 400, "INVALID_BODY", "Revoking a state promotion requires a reason.");
        return true;
      }
      success(response, memory.resolveHighLevelProposal(type, id, {
        action: type === "state-promotion" ? "revoke" : "dismiss",
        actor: body.actor,
        reason: body.reason,
      }));
      return true;
    }
    if (type !== "relation") {
      failure(response, 400, "UNSUPPORTED_REVOCATION", "This proposal type does not support withdrawal.");
      return true;
    }
    const body = await readJson(request, bodyLimit);
    success(response, memory.revokeHighLevelRelation(id, {
      actor: body.actor,
      reason: body.reason,
    }));
    return true;
  }
  const highLevelProposal = highLevelProposalPath(url.pathname);
  if (method === "GET" && highLevelProposal) {
    const data = memory.getHighLevelProposal(highLevelProposal.type, highLevelProposal.id);
    if (!data) failure(response, 404, "PROPOSAL_NOT_FOUND", "High-level proposal was not found.");
    else success(response, data);
    return true;
  }
  return false;
}
