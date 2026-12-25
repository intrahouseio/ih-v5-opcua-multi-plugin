/**
 * certmanager.js
 * Автогенерация PKI-структуры средствами Node.js (node-forge + crypto). 
 */
const fs = require("fs").promises;
const fsSync = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const forge = require("node-forge");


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
        const privateKeyDerFile = path.join(ownPrivateDir, 'private_key.der');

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
            await this._generateCert(certificateFile, privateKeyFile, certificateDerFile, privateKeyDerFile);
            plugin.log(`[certmanager] Generated new certificate in ${ownCertsDir}`, 1);
        } else {
            // Убедимся, что есть DER-копии (нужны C++ аддону)
            if (!fsSync.existsSync(certificateDerFile)) {
                await this._pemToDer(certificateFile, certificateDerFile);
            }
            if (!fsSync.existsSync(privateKeyDerFile)) {
                await this._pemToDer(privateKeyFile, privateKeyDerFile);
            }
            plugin.log(`[certmanager] Using existing certificate: ${certificateFile}`, 2);
        }

        cachedResult = {
            pkiDir,
            privateKeyFile,
            privateKeyDerFile,
            certificateFile,
            certificateDerFile
        };
        cachedPath = pkiDir;
        return cachedResult;
    },

    async _generateCert(certificateFile, privateKeyFile, certificateDerFile, privateKeyDerFile) {
        const hostname = os.hostname();
        const ips = getIpAddresses();

        // 1. Генерируем RSA-ключ (2048 бит) — нативно через crypto (быстро)
        const { privateKey: privateKeyPem, publicKey: publicKeyPem } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
        });

        // 2. Конвертируем в node-forge
        const forgePrivateKey = forge.pki.privateKeyFromPem(privateKeyPem);
        const forgePublicKey = forge.pki.publicKeyFromPem(publicKeyPem);

        // 3. Создаём X.509 v3 сертификат
        const cert = forge.pki.createCertificate();
        cert.publicKey = forgePublicKey;
        cert.serialNumber = crypto.randomBytes(16).toString('hex');
        cert.validity.notBefore = new Date();
        cert.validity.notAfter = new Date();
        cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 1);

        const attrs = [
            { name: 'commonName', value: hostname },
            { name: 'countryName', value: 'RU' },
            { shortName: 'ST', value: 'Moscow' },
            { name: 'localityName', value: 'Moscow' },
            { name: 'organizationName', value: 'IntraSCADA' },
            { shortName: 'OU', value: 'Client' }
        ];
        cert.setSubject(attrs);
        cert.setIssuer(attrs);  // Самоподписанный

        // 4. Расширения X.509 v3
        const altNames = [
            { type: 2, value: hostname },      // DNS.1 = hostname
            { type: 2, value: 'localhost' },   // DNS.2 = localhost
            { type: 6, value: `urn:${hostname}:NodeOPCUA-Client` },  // URI (совпадает с app.js)
            { type: 7, ip: '127.0.0.1' }       // IP.1 = 127.0.0.1
        ];
        ips.forEach(ip => altNames.push({ type: 7, ip }));

        cert.setExtensions([
            { name: 'basicConstraints', cA: false },
            {
                name: 'keyUsage',
                digitalSignature: true,
                nonRepudiation: true,
                keyEncipherment: true,
                dataEncipherment: true
            },
            { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
            { name: 'subjectAltName', altNames: altNames }
        ]);

        // 5. Подписываем сертификат приватным ключом (SHA-256)
        cert.sign(forgePrivateKey, forge.md.sha256.create());

        // 6. Пишем PEM
        const certPem = forge.pki.certificateToPem(cert);
        await fs.writeFile(certificateFile, certPem, 'utf8');
        await fs.writeFile(privateKeyFile, privateKeyPem, 'utf8');

        // 7. Пишем DER
        const certAsn1 = forge.pki.certificateToAsn1(cert);
        const certDer = Buffer.from(forge.asn1.toDer(certAsn1).getBytes(), 'binary');
        await fs.writeFile(certificateDerFile, certDer);

        // Приватный ключ — Node.js уже выдал PKCS#8 PEM, DER получаем base64-декодированием
        const keyDer = Buffer.from(
            privateKeyPem.replace(/-----[^-]+-----|\s+/g, ''),
            'base64'
        );
        await fs.writeFile(privateKeyDerFile, keyDer);
    },

    async _pemToDer(pemFile, derFile) {
        const pem = await fs.readFile(pemFile, 'utf8');
        const der = Buffer.from(pem.replace(/-----[^-]+-----|\s+/g, ''), 'base64');
        await fs.writeFile(derFile, der);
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