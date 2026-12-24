// HttpSender script (Graal.js) for the ZAP DAST API plans.
//
// Rendered per run by scripts/security-gates.mjs with a FRESHLY minted bearer
// token (tokens never live in VCS — the rendered file lands in the
// git-ignored e2e/reports/zap/ tree).
//
// Placeholders:
//   {{USER}}       staff | patient (documentation only)
//   {{API_TARGET}} API base URL as reachable from the ZAP container (host:port)
//   {{TOKEN}}      freshly minted access token (15-min TTL)
//
// Shape mirrors ZAP's bundled "AddZapHeader GraalJS.js" template (top-level
// sendingRequest/responseReceived functions). The script TYPE comes from the
// httpsender/ subfolder it is loaded from (AF `script` job, action: loaddir;
// the subfolder name must match the lowercase ScriptType name exactly).
function sendingRequest(msg, initiator, helper) {
    var uri = msg.getRequestHeader().getURI().toString();
    if (uri.indexOf("{{API_TARGET}}") !== -1) {
        msg.getRequestHeader().setHeader("Authorization", "Bearer {{TOKEN}}");
    }
}
function responseReceived(msg, initiator, helper) {
    // Nothing to do here.
}
