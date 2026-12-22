import { describe, expect, it } from "vitest";
import { extractProxySecrets, parseProxyInput, ProxyFormatError, sanitizeSecretText } from "@server/antidebot/proxy-format";

describe("parseProxyInput", () => {
  it("парсит ip:port:user:pass при protocol=auto в кандидатов socks5 и http", () => {
    const result = parseProxyInput("203.0.113.10:8080:alice:s3cr3t", "auto");
    expect(result).toEqual([
      "socks5://alice:s3cr3t@203.0.113.10:8080",
      "http://alice:s3cr3t@203.0.113.10:8080",
    ]);
  });

  it("учитывает двоеточия и спецсимволы в пароле формата ip:port:user:pass", () => {
    const result = parseProxyInput("203.0.113.10:1080:user@name:p@ss:w/rd#1", "socks5");
    expect(result).toEqual(["socks5://user%40name:p%40ss%3Aw%2Frd%231@203.0.113.10:1080"]);
  });

  it("парсит user:pass@ip:port с выбором протокола", () => {
    expect(parseProxyInput("bob:pass123@198.51.100.5:3128", "auto")).toEqual([
      "socks5://bob:pass123@198.51.100.5:3128",
      "http://bob:pass123@198.51.100.5:3128",
    ]);
    expect(parseProxyInput("bob:pass123@198.51.100.5:3128", "http")).toEqual([
      "http://bob:pass123@198.51.100.5:3128",
    ]);
    expect(parseProxyInput("bob:pass123@198.51.100.5:3128", "socks5")).toEqual([
      "socks5://bob:pass123@198.51.100.5:3128",
    ]);
  });

  it("парсит явные схемы http, https, socks5, socks5h без подмены при auto", () => {
    expect(parseProxyInput("http://u:p@198.51.100.7:8000", "auto")).toEqual(["http://u:p@198.51.100.7:8000"]);
    expect(parseProxyInput("https://u:p@proxy.example.com:8443", "auto")).toEqual(["https://u:p@proxy.example.com:8443"]);
    expect(parseProxyInput("socks5://u:p@198.51.100.7:1080", "auto")).toEqual(["socks5://u:p@198.51.100.7:1080"]);
    expect(parseProxyInput("socks5h://u:p@198.51.100.7:1080", "auto")).toEqual(["socks5h://u:p@198.51.100.7:1080"]);
  });

  it("поддерживает доменное имя в ip:port:user:pass и user:pass@host:port", () => {
    expect(parseProxyInput("isp.proxy.example.com:9000:u1:p1", "auto")).toEqual([
      "socks5://u1:p1@isp.proxy.example.com:9000",
      "http://u1:p1@isp.proxy.example.com:9000",
    ]);
    expect(parseProxyInput("u1:p1@isp.proxy.example.com:9000", "http")).toEqual([
      "http://u1:p1@isp.proxy.example.com:9000",
    ]);
  });

  it("отклоняет пустые, битые строки, плохие порты и неподдерживаемые схемы", () => {
    for (const bad of [
      "",
      "   ",
      "not-a-proxy",
      "203.0.113.10:0:u:p",
      "203.0.113.10:70000:u:p",
      "203.0.113.10:abc:u:p",
      "ftp://u:p@203.0.113.10:21",
      "http://u:p@203.0.113.10",
      "203.0.113.10:8080\nnewline",
      "socks5://u:p@:1080",
    ]) {
      expect(() => parseProxyInput(bad, "auto"), `должно отклонить: ${JSON.stringify(bad)}`).toThrow(ProxyFormatError);
    }
  });

  it("отклоняет localhost, loopback, link-local, метаданные и приватные IP", () => {
    for (const blocked of [
      "localhost:8080:u:p",
      "sub.localhost:8080:u:p",
      "127.0.0.1:8080:u:p",
      "127.10.20.30:8080:u:p",
      "0.0.0.0:8080:u:p",
      "10.0.0.1:8080:u:p",
      "172.16.0.1:8080:u:p",
      "172.31.255.254:8080:u:p",
      "192.168.1.1:8080:u:p",
      "169.254.169.254:80:u:p",
      "100.64.0.1:8080:u:p",
      "http://u:p@[::1]:8080",
      "http://u:p@[::]:8080",
      "http://u:p@[0:0:0:0:0:0:0:1]:8080",
      "http://u:p@[fe80::1]:8080",
      "http://u:p@[febf::1]:8080",
      "http://u:p@[fec0::1]:8080",
      "http://u:p@[feff::1]:8080",
      "http://u:p@[100::1]:8080",
      "http://u:p@[2001:db8::1]:8080",
      "http://u:p@[fc00::1]:8080",
      "http://u:p@[fd12:3456::1]:8080",
      "http://u:p@[ff02::1]:8080",
      "http://u:p@[::127.0.0.1]:8080",
      "http://u:p@[::10.0.0.1]:8080",
      "http://u:p@[::7f00:1]:8080",
      "http://u:p@[::ffff:127.0.0.1]:8080",
      "http://u:p@[::ffff:7f00:1]:8080",
      "http://u:p@[0:0:0:0:0:ffff:169.254.169.254]:8080",
      "http://u:p@[::ffff:0:127.0.0.1]:8080",
      "http://u:p@[::ffff:0:10.0.0.1]:8080",
      "http://u:p@[64:ff9b::127.0.0.1]:8080",
      "http://u:p@[64:ff9b::169.254.169.254]:8080",
      "http://u:p@[64:ff9b::7f00:1]:8080",
      "http://u:p@[64:ff9b:1::1]:8080",
      "http://u:p@[64:ff9b:1::198.51.100.5]:8080",
      "http://u:p@[64:ff9b:1:abcd::1]:8080",
      "http://u:p@[2002:7f00:0001::1]:8080",
      "http://u:p@[2002:a9fe:a9fe::1]:8080",
      "http://u:p@[2002:0a00:0001::1]:8080",
      "http://u:p@[2001:0000:4136:e378::1]:8080",
      "http://u:p@[2001::1]:8080",
      "http://u:p@2130706433:8080",
      "socks5://u:p@mybox.local:1080",
    ]) {
      expect(() => parseProxyInput(blocked, "auto"), `должно отклонить приватный адрес: ${blocked}`).toThrow(ProxyFormatError);
    }
  });

  it("разрешает публичные IPv6, включая публичные IPv4-mapped, NAT64 и 6to4", () => {
    for (const allowed of [
      "http://u:p@[2606:4700:4700::1111]:8080",
      "http://u:p@[2001:4860:4860::8888]:8080",
      "http://u:p@[::ffff:203.0.113.10]:8080",
      "http://u:p@[64:ff9b::198.51.100.5]:8080",
      "http://u:p@[2002:cb00:710a::1]:8080",
    ]) {
      expect(parseProxyInput(allowed, "auto")).toHaveLength(1);
    }
  });

  it("отклоняет битое percent-экранирование в URL как ProxyFormatError (а не URIError)", () => {
    expect(() => parseProxyInput("http://user:%E0%A4%A@203.0.113.10:8080", "auto")).toThrow(ProxyFormatError);
    expect(() => parseProxyInput("socks5://%ZZ:pass@203.0.113.10:1080", "auto")).toThrow(ProxyFormatError);
  });

  it("extractProxySecrets извлекает пароль прокси отдельно, и sanitizeSecretText маскирует его без полного URL", () => {
    const raw = "203.0.113.10:8080:alice:MyS3cr3tPass!";
    const url = "http://alice:MyS3cr3tPass%21@203.0.113.10:8080";
    const secrets = [...extractProxySecrets(raw), ...extractProxySecrets(url)];

    const cleaned = sanitizeSecretText("Proxy auth failed for password MyS3cr3tPass! (encoded MyS3cr3tPass%21)", secrets);
    expect(cleaned).not.toContain("MyS3cr3tPass!");
    expect(cleaned).not.toContain("MyS3cr3tPass%21");
    expect(cleaned).toContain("***");
  });

  it("sanitizeSecretText маскирует короткие пароли прокси длиной 1–3 символа", () => {
    for (const pwd of ["z", "ab", "p9!"]) {
      const secrets = extractProxySecrets(`203.0.113.10:8080:alice:${pwd}`);
      const cleaned = sanitizeSecretText(`auth failed: ${pwd}`, secrets);
      expect(cleaned, `пароль ${pwd}`).not.toContain(pwd);
      expect(cleaned, `пароль ${pwd}`).toContain("***");
    }
  });
});
