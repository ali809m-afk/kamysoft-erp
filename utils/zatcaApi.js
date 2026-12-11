const crypto = require('crypto');

// ZATCA Fatoora e-invoicing gateway (Phase 2)
// sandbox    = Developer portal (free test environment, OTP 123345)
// simulation = Simulation portal (fatoora.zatca.gov.sa > Simulation)
// production = Core / live
const BASE_URLS = {
    sandbox: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal',
    simulation: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation',
    production: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core'
};
const ZATCA_ENVS = Object.keys(BASE_URLS);
const REQUEST_TIMEOUT_MS = Number(process.env.ZATCA_TIMEOUT_MS) || 30000;

function getBaseUrl(env) {
    return BASE_URLS[env] || BASE_URLS.sandbox;
}

function normalizeHashBase64(hashInput) {
    const trimmed = String(hashInput || '').trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
        return Buffer.from(trimmed, 'hex').toString('base64');
    }
    return trimmed;
}

function extractUuidFromXmlBase64(xmlBase64, explicitUuid) {
    if (explicitUuid) return explicitUuid;
    try {
        const xml = Buffer.from(xmlBase64, 'base64').toString('utf8');
        const match = xml.match(/<cbc:UUID>([^<]+)<\/cbc:UUID>/);
        if (match && match[1]) return match[1].trim();
    } catch {}
    return crypto.randomUUID();
}

/**
 * ZATCA's binarySecurityToken is base64( base64(certificate DER) ).
 * Accepts the token itself, the certificate as PEM, or the certificate as base64 DER.
 */
function toBinarySecurityToken(cert) {
    const trimmed = String(cert || '').trim();
    if (!trimmed) return '';
    if (trimmed.includes('BEGIN CERTIFICATE')) {
        const body = trimmed.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
        return Buffer.from(body).toString('base64');
    }
    const compact = trimmed.replace(/\s+/g, '');
    // base64 DER of a certificate always starts with "MII"; base64 of that text starts with "TUlJ"
    if (compact.startsWith('MII')) return Buffer.from(compact).toString('base64');
    return compact;
}

/** Certificate PEM from a binarySecurityToken */
function tokenToCertificatePem(binarySecurityToken) {
    const body = Buffer.from(String(binarySecurityToken || ''), 'base64').toString('utf8').replace(/\s+/g, '');
    const wrapped = (body.match(/.{1,64}/g) || [body]).join('\n');
    return `-----BEGIN CERTIFICATE-----\n${wrapped}\n-----END CERTIFICATE-----`;
}

function basicAuth(certOrToken, secret) {
    return `Basic ${Buffer.from(`${toBinarySecurityToken(certOrToken)}:${secret}`).toString('base64')}`;
}

/** Short readable text for ZATCA error / warning lists */
function messagesOf(list) {
    return (Array.isArray(list) ? list : []).map(m => [m.code, m.message].filter(Boolean).join(': ')).filter(Boolean);
}

async function callZatca(env, path, { headers = {}, body }) {
    let response;
    try {
        response = await fetch(`${getBaseUrl(env)}${path}`, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Accept-Version': 'V2',
                'Accept-Language': 'en',
                'Content-Type': 'application/json',
                ...headers
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
    } catch (e) {
        const err = new Error(`Could not reach ZATCA (${env}): ${e.name === 'TimeoutError' ? 'no answer within ' + Math.round(REQUEST_TIMEOUT_MS / 1000) + ' s' : e.message}`);
        err.network = true;
        throw err;
    }
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text.slice(0, 300) }; }
    return { httpStatus: response.status, ok: response.ok, data };
}

function describeFailure(httpStatus, data) {
    if (httpStatus === 401) return 'ZATCA refused the credentials (401). Register the device again.';
    const v = data.validationResults || {};
    const errors = messagesOf(v.errorMessages);
    if (errors.length) return errors.join(' | ');
    return data.message || data.errors?.[0]?.message || data.dispositionMessage || `HTTP ${httpStatus}`;
}

function csidResult({ httpStatus, ok, data }, what) {
    if (!ok || !data.binarySecurityToken || !data.secret) {
        const err = new Error(`${what} failed: ${describeFailure(httpStatus, data)}`);
        err.httpStatus = httpStatus;
        throw err;
    }
    return {
        binarySecurityToken: data.binarySecurityToken,
        certificatePem: tokenToCertificatePem(data.binarySecurityToken),
        secret: data.secret,
        requestId: String(data.requestID ?? data.requestId ?? ''),
        dispositionMessage: data.dispositionMessage || ''
    };
}

/** Step 1 - Compliance CSID (CCSID) from the CSR and the OTP issued on the Fatoora portal */
async function registerDevice(otp, csrPem, env = 'sandbox') {
    if (!/^\d{6}$/.test(String(otp || ''))) throw new Error('A 6-digit OTP from the Fatoora portal is required.');
    const res = await callZatca(env, '/compliance', {
        headers: { OTP: String(otp) },
        body: { csr: Buffer.from(csrPem).toString('base64') }
    });
    return csidResult(res, 'Compliance certificate request');
}

/** Step 2 - Compliance check of one sample invoice, signed with the compliance certificate */
async function complianceCheck(signedXml, invoiceHash, uuid, complianceToken, complianceSecret, env = 'sandbox') {
    const res = await callZatca(env, '/compliance/invoices', {
        headers: { Authorization: basicAuth(complianceToken, complianceSecret) },
        body: { invoiceHash: normalizeHashBase64(invoiceHash), uuid, invoice: Buffer.from(signedXml, 'utf8').toString('base64') }
    });
    const v = res.data.validationResults || {};
    const passed = res.ok && v.status !== 'ERROR' &&
        (res.data.reportingStatus === 'REPORTED' || res.data.clearanceStatus === 'CLEARED');
    return {
        passed,
        httpStatus: res.httpStatus,
        status: res.data.reportingStatus || res.data.clearanceStatus || v.status || `HTTP ${res.httpStatus}`,
        errors: passed ? [] : (messagesOf(v.errorMessages).length ? messagesOf(v.errorMessages) : [describeFailure(res.httpStatus, res.data)]),
        warnings: messagesOf(v.warningMessages)
    };
}

/** Step 3 - Production CSID (PCSID), used to report real invoices */
async function getProductionCsid(complianceRequestId, complianceToken, complianceSecret, env = 'sandbox') {
    const res = await callZatca(env, '/production/csids', {
        headers: { Authorization: basicAuth(complianceToken, complianceSecret) },
        body: { compliance_request_id: String(complianceRequestId) }
    });
    return csidResult(res, 'Production certificate request');
}

/**
 * Send a signed invoice. Never throws for a ZATCA rejection; returns accepted=false with the errors.
 * Throws only when ZATCA could not be reached (err.network = true).
 */
async function submitInvoice(kind, signedXmlBase64, invoiceHash, certOrToken, secret, env = 'sandbox', uuid = null) {
    const isClearance = kind === 'clearance';
    const res = await callZatca(env, isClearance ? '/invoices/clearance/single' : '/invoices/reporting/single', {
        headers: { Authorization: basicAuth(certOrToken, secret), 'Clearance-Status': isClearance ? '1' : '0' },
        body: {
            invoiceHash: normalizeHashBase64(invoiceHash),
            uuid: extractUuidFromXmlBase64(signedXmlBase64, uuid),
            invoice: signedXmlBase64
        }
    });
    const v = res.data.validationResults || {};
    const status = isClearance ? res.data.clearanceStatus : res.data.reportingStatus;
    const accepted = res.ok && (isClearance ? status === 'CLEARED' : status === 'REPORTED');
    return {
        accepted,
        httpStatus: res.httpStatus,
        status: status || `HTTP ${res.httpStatus}`,
        errors: accepted ? [] : (messagesOf(v.errorMessages).length ? messagesOf(v.errorMessages) : [describeFailure(res.httpStatus, res.data)]),
        warnings: messagesOf(v.warningMessages),
        clearedInvoice: res.data.clearedInvoice || null,
        raw: res.data
    };
}

const reportInvoice = (xmlBase64, hash, cert, secret, env, uuid) => submitInvoice('reporting', xmlBase64, hash, cert, secret, env, uuid);
const clearInvoice = (xmlBase64, hash, cert, secret, env, uuid) => submitInvoice('clearance', xmlBase64, hash, cert, secret, env, uuid);

module.exports = {
    ZATCA_ENVS,
    getBaseUrl,
    toBinarySecurityToken,
    tokenToCertificatePem,
    registerDevice,
    complianceCheck,
    getProductionCsid,
    reportInvoice,
    clearInvoice
};
