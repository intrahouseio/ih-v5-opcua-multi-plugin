/**
 * certmanager.js
 * Автогенерация PKI-структуры через openssl CLI (без node-opcua)
 */
const fs = require("fs").promises;
const fsSync = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileP = promisify(execFile);

let cachedResult = null;
let cachedPath = '';

module.exports = {
    async start(plugin, pluginbasepath) {
        this.plugin = plugin;
        const pkiDir = path.join(pluginbasepath, 'pki');

        if (cachedResult && cachedPath === pkiDir) {
            return cachedResult;
        }

        const ownCertsDir = path.join(pkiDir, 'own/certs');
        const ownPrivateDir = path.join(pkiDir, 'own/private');
        const certificateFile = path.join(ownCertsDir, 'certificate.pem');
        const certificateDerFile = path.join(ownCertsDir, 'certificate.der');
        const privateKeyFile = path.join(ownPrivateDir, 'private_key.pem');
        const opensslCnf = path.join(pkiDir, 'own/openssl.cnf');

        // 1. Создаём всю структуру папок
        for (const sub of [
            'own/certs', 'own/private',
            'trusted/certs', 'trusted/crl',
            'issuers/certs', 'issuers/crl',
            'rejected/certs', 'rejected/crl'
        ]) {
            await fs.mkdir(path.join(pkiDir, sub), { recursive: true }).catch(() => {});
        }

        // 2. Если нет сертификата — генерируем
        const certExists = fsSync.existsSync(certificateFile) && fsSync.existsSync(privateKeyFile);
        if (!certExists) {
            await this._generateCert(opensslCnf, privateKeyFile, certificateFile, certificateDerFile);
            plugin.log(`[certmanager] Generated new certificate in ${ownCertsDir}`, 1);
        } else {
            // Убедимся, что есть DER-копия (нужна C++ аддону)
            if (!fsSync.existsSync(certificateDerFile)) {
                await this._pemToDer(certificateFile, certificateDerFile);
            }
            plugin.log(`[certmanager] Using existing certificate: ${certificateFile}`, 2);
        }

        cachedResult = {
            pkiDir,
            privateKeyFile,
            certificateFile,
            certificateDerFile
        };
        cachedPath = pkiDir;
        return cachedResult;
    },

    async _generateCert(opensslCnf, privateKeyFile, certificateFile, certificateDerFile) {
        const hostname = os.hostname();
        const ips = getIpAddresses();

        // Генерируем конфиг OpenSSL
        const altNamesLines = [
            `DNS.1 = ${hostname}`,
            `DNS.2 = localhost`,
            ...ips.map((ip, i) => `IP.${i + 1} = ${ip}`),
            `URI.1 = urn:${hostname}:NodeOPCUA-Client`
        ].join('\n');

        const cnf = `[ req ]
        default_bits = 2048
        default_md = sha256
        distinguished_name = req_dn
        req_extensions = v3_req
        prompt = no

        [ req_dn ]
        CN = ${hostname}
        OU = Client
        O = IntraSCADA
        L = Moscow
        ST = Moscow
        C = RU

        [ v3_req ]
        basicConstraints = CA:FALSE
        keyUsage = critical, digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment
        extendedKeyUsage = serverAuth, clientAuth
        subjectAltName = @alt_names

        [ alt_names ]
        URI.1 = urn:${hostname}:NodeOPCUA-Client
        DNS.1 = ${hostname}
        DNS.2 = localhost
        IP.1 = 127.0.0.1
        `;

        await fs.mkdir(path.dirname(opensslCnf), { recursive: true });
        await fs.writeFile(opensslCnf, cnf, 'utf8');

        const tmpCsr = privateKeyFile + '.csr';

        try {
            // 1. Приватный ключ
            await execFileP('openssl', ['genrsa', '-out', privateKeyFile, '2048']);

            // 2. CSR
            await execFileP('openssl', [
                'req', '-new',
                '-key', privateKeyFile,
                '-out', tmpCsr,
                '-config', opensslCnf
            ]);

            // 3. Самоподписанный сертификат (PEM)
            await execFileP('openssl', [
                'x509', '-req',
                '-in', tmpCsr,
                '-signkey', privateKeyFile,
                '-out', certificateFile,
                '-days', '365',
                '-extensions', 'v3_req',
                '-extfile', opensslCnf
            ]);

            // 4. PEM → DER
            await this._pemToDer(certificateFile, certificateDerFile);
        } finally {
            // Удаляем временный CSR
            await fs.unlink(tmpCsr).catch(() => {});
        }
    },

    async _pemToDer(pemFile, derFile) {
        await execFileP('openssl', [
            'x509', '-in', pemFile,
            '-outform', 'DER',
            '-out', derFile
        ]);
    }
};

function getIpAddresses() {
    const interfaces = os.networkInterfaces();
    const ips = [];
    for (let iface of Object.values(interfaces)) {
        for (let alias of iface) {
            if (alias.family === "IPv4" && !alias.internal) {
                ips.push(alias.address);
            }
        }
    }
    return ips;
}