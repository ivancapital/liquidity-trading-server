import fs from "fs";
import path from "path";
import { pbkdf2, timingSafeEqual } from "crypto";
import { promisify } from "util";
import SHA256 from "crypto-js/sha256";
import CryptoJS from "crypto-js";

const LOGIN_HASH_WINDOW_SECONDS = 300; // 5 minutes
const LOGIN_HASH_ITERATIONS = 100000;

var aes_key = "";
var aes_iv = "";

const toHex = (wordArray: CryptoJS.lib.WordArray): string => {
  return CryptoJS.enc.Hex.stringify(wordArray);
}

const hexToWordArray = (hex: string): CryptoJS.lib.WordArray => {
  return CryptoJS.enc.Hex.parse(hex);
}

export const merkleRoot = (hashes: string[]): string => {
  if (hashes.length === 0) {
    throw new Error("No file hashes provided");
  }

  let level = hashes;

  while (level.length > 1) {
    const nextLevel: string[] = [];

    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left; // duplicate last if odd

      // Combine (left + right), convert back to WordArray, hash again
      const combined = hexToWordArray(left + right);
      const hashed = SHA256(combined);

      nextLevel.push(toHex(hashed));
    }

    level = nextLevel;
  }

  return level[0];
}

const merkleRootFromFiles16 = (files: string[]): string => {
  const leafHashes = files.map((file) => {
    const data = fs.readFileSync(path.resolve(file));
    const hash = SHA256(CryptoJS.lib.WordArray.create(data));
    return toHex(hash);
  });

  return merkleRoot(leafHashes).slice(0, 16);
}

const getTsFiles = (dir: string, fileList: string[] = []): string[] => {
  const files = fs.readdirSync(dir);

  for (const file of files) {
    const fullPath = path.join(dir, file);
    const stat = fs.statSync(fullPath);

    // Skip excluded directories
    if (stat.isDirectory()) {
      if (file === "node_modules" || file === "log") continue;
      getTsFiles(fullPath, fileList); // recurse
    } else if (fullPath.endsWith(".ts") && !fullPath.endsWith(".d.ts")) {
      fileList.push(fullPath);
    }
  }

  return fileList;
}

export const generateKeys = () => {
  if (aes_iv != "")
    return;

  //const files = getTsFiles("./");
  //aes_iv = merkleRootFromFiles16(files);
  //aes_key = CryptoJS.lib.WordArray.random(16).toString(CryptoJS.enc.Hex);

  aes_key = '77ed4bd8f61c1069'; // use default key

  //console.log(aes_iv);
}

export const getKey = (): string => aes_key;
export const getIV = (): string => aes_iv;

const pbkdf2Async = promisify(pbkdf2);

/**
 * Login password expected from the client: PBKDF2-SHA256(iv, salt = current 5-minute bucket).
 * Runs on the libuv thread pool so logins do not block trading sessions.
 */
const getLoginHash = async (): Promise<string> => {
  const unixTimestamp = Math.floor(Date.now() / 1000);
  const rounded = unixTimestamp - (unixTimestamp % LOGIN_HASH_WINDOW_SECONDS);

  const hash = await pbkdf2Async(getIV(), `${rounded}`, LOGIN_HASH_ITERATIONS, 32, 'sha256');

  return hash.toString('hex').toUpperCase();
}

export const verifyLoginPassword = async (password: string): Promise<boolean> => {
  const expected = Buffer.from(await getLoginHash());
  const actual = Buffer.from(password);

  return expected.length == actual.length && timingSafeEqual(new Uint8Array(expected), new Uint8Array(actual));
}
