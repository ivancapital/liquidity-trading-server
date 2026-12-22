import { ExchangeType, TradeType } from "../../models/enums";
import { LiquidityCcxtTrade } from "./ccxt-base";

const KUCOIN_FUTURES_CANDLE_LIMIT = 200;

/** Session options: apiKey, apiSecret. */
export class LiquidityBybitTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.BYBIT;
  protected readonly spotId = "bybit";
  protected readonly futuresId = "bybit";

  // bybit rejects a leverage request that changes nothing (retCode 110043)
  protected isLeverageUnchangedError(error: any): boolean {
    return /110043|leverage not modified/i.test(`${error?.message ?? error}`);
  }
}

/**
 * Coinbase Advanced Trade. Session options: apiKey = CDP key name ("organizations/.../apiKeys/..."),
 * apiSecret = its EC private key (PEM).
 */
export class LiquidityCoinbaseTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.COINBASE;
  protected readonly spotId = "coinbase";
  protected readonly futuresId = "coinbase";
  protected readonly candleLimit = 300;

  protected getCredentials(): any {
    return {
      apiKey: this.options.apiKey,
      // a PEM key sent through a form or env file arrives with literal "\n" instead of line breaks
      secret: this.options.apiSecret ? `${this.options.apiSecret}`.replace(/\\n/g, "\n") : this.options.apiSecret,
    };
  }
}

/**
 * Kraken spot and Kraken Futures are separate platforms with separate keys.
 * Session options: apiKey, apiSecret for spot; futuresApiKey, futuresApiSecret for futures.
 */
export class LiquidityKrakenTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.KRAKEN;
  protected readonly spotId = "kraken";
  protected readonly futuresId = "krakenfutures";

  protected getCredentials(marketType: TradeType): any {
    if (marketType == TradeType.FUTURES)
      return { apiKey: this.options.futuresApiKey, secret: this.options.futuresApiSecret };

    return { apiKey: this.options.apiKey, secret: this.options.apiSecret };
  }

  // spot pairs are named by their altname ("XBTUSD"), the name kraken's own api and site show, not the legacy id ("XXBTZUSD")
  protected getLiquiditySymbol(market: any): string {
    return market.spot ? market.info?.altname ?? market.id : market.id;
  }
}

/** Session options: apiKey, apiSecret. */
export class LiquidityGateTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.GATE;
  protected readonly spotId = "gate";
  protected readonly futuresId = "gate";
  protected readonly separateTriggerOrders = true;
}

/** Session options: apiKey, apiSecret, apiPass (api passphrase). */
export class LiquidityBitgetTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.BITGET;
  protected readonly spotId = "bitget";
  protected readonly futuresId = "bitget";
  protected readonly separateTriggerOrders = true;

  // bitget spot has no 2h candles although ccxt lists them
  protected isTimeframeServed(market: any, interval: string): boolean {
    return !(market.spot && interval == "2h");
  }
}

/** Session options: apiKey, apiSecret. */
export class LiquidityBingxTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.BINGX;
  protected readonly spotId = "bingx";
  protected readonly futuresId = "bingx";

  // leverage is set per position side; BOTH is the side of one-way mode
  protected getLeverageParams(): any {
    return { side: "BOTH" };
  }
}

/** Spot only: ccxt does not trade lbank contracts. Session options: apiKey, apiSecret. */
export class LiquidityLbankTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.LBANK;
  protected readonly spotId = "lbank";
  protected readonly futuresId = null;

  // lbank answers "Internal error" to 2h and 6h candle requests
  protected isTimeframeServed(market: any, interval: string): boolean {
    return interval != "2h" && interval != "6h";
  }
}

/** Crypto.com Exchange. Session options: apiKey, apiSecret. */
export class LiquidityCryptocomTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.CRYPTOCOM;
  protected readonly spotId = "cryptocom";
  protected readonly futuresId = "cryptocom";
  protected readonly candleLimit = 300;
}

/** Session options: apiKey, apiSecret, apiPass (api passphrase). The same key serves spot and futures. */
export class LiquidityKucoinTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.KUCOIN;
  protected readonly spotId = "kucoin";
  protected readonly futuresId = "kucoinfutures";
  protected readonly separateTriggerOrders = true;

  // kucoin futures has no 6h candles although ccxt lists them
  protected isTimeframeServed(market: any, interval: string): boolean {
    return !(market.contract && interval == "6h");
  }

  // kucoin futures returns at most 200 candles counted from the start time, and old ones when no start is given
  protected getCandleRequest(market: any, timeframeSeconds: number, count: number) {
    if (!market.contract)
      return { limit: count };

    const limit = Math.min(count, KUCOIN_FUTURES_CANDLE_LIMIT);

    return { since: Date.now() - limit * timeframeSeconds * 1000, limit };
  }
}

/**
 * Lighter perpetuals. Session options: apiKey = L1 (ethereum) private key of the account,
 * apiSecret = account index (optional, looked up from the wallet when left out),
 * apiPass = api key index (optional).
 *
 * Signing orders needs lighter's signer library, which ccxt loads from disk:
 * LIGHTER_SIGNER_LIBRARY_PATH (https://github.com/elliottech/lighter-python/tree/main/lighter/signers)
 * and LIGHTER_WASM_EXEC_PATH (https://github.com/ccxt/lighter-wasm). Market data works without them.
 */
export class LiquidityLighterTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.LIGHTER;
  protected readonly spotId = null;
  protected readonly futuresId = "lighter";

  protected getCredentials(): any {
    return { privateKey: this.options.privateKey ?? this.options.apiKey };
  }

  protected getClientOptions(): any {
    const options: any = {
      // ccxt charges its own builder fee on orders unless this is off
      builderFee: false,
      libraryPath: process.env.LIGHTER_SIGNER_LIBRARY_PATH || undefined,
      wasmExecPath: process.env.LIGHTER_WASM_EXEC_PATH || undefined,
    };

    const accountIndex = this.options.accountIndex ?? this.options.apiSecret;
    const apiKeyIndex = this.options.apiKeyIndex ?? this.options.apiPass;
    if (accountIndex != null && accountIndex !== "")
      options.accountIndex = Number(accountIndex);
    if (apiKeyIndex != null && apiKeyIndex !== "")
      options.apiKeyIndex = Number(apiKeyIndex);

    return { options };
  }

  // lighter identifies markets by a number; clients use the pair name instead
  protected getLiquiditySymbol(market: any): string {
    return `${market.base}${market.quote}`;
  }
}

/**
 * Aster spot and perpetuals (v3 api, signed with a wallet key).
 * Session options: apiKey = private key of the wallet, apiSecret = signer (api wallet) address
 * when it differs from the wallet.
 */
export class LiquidityAsterTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.ASTER;
  protected readonly spotId = "aster";
  protected readonly futuresId = "aster";

  protected getCredentials(): any {
    return { privateKey: this.options.privateKey ?? this.options.apiKey };
  }

  protected getClientOptions(): any {
    // ccxt charges its own builder fee on orders unless this is off
    const options: any = { builderFee: false };
    if (this.options.apiSecret)
      options.signerAddress = this.options.apiSecret;

    return { options };
  }
}

/**
 * Paradex perpetuals. Session options: apiKey = Paradex account address,
 * apiSecret = Paradex private key (both shown in the Paradex wallet panel).
 */
export class LiquidityParadexTrade extends LiquidityCcxtTrade {
  exchange = ExchangeType.PARADEX;
  protected readonly spotId = null;
  protected readonly futuresId = "paradex";

  protected getCredentials(): any {
    return { walletAddress: this.options.apiKey, privateKey: this.options.apiSecret };
  }

  protected getClientOptions(): any {
    if (!this.options.apiKey || !this.options.apiSecret)
      return {};

    // the paradex (L2) account signs directly; without this ccxt derives one from an ethereum key
    return { options: { paradexAccount: { address: this.options.apiKey, privateKey: this.options.apiSecret } } };
  }
}
