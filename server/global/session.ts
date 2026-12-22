import { ExchangeType } from "../models/enums";
import { logger } from "../monitor/logger";
import { LiquidityBinanceTrade } from "../services/liquidity-trade/binance";
import { LiquidityAsterTrade, LiquidityBingxTrade, LiquidityBitgetTrade, LiquidityBybitTrade, LiquidityCoinbaseTrade, LiquidityCryptocomTrade, LiquidityGateTrade, LiquidityKrakenTrade, LiquidityKucoinTrade, LiquidityLbankTrade, LiquidityLighterTrade, LiquidityParadexTrade } from "../services/liquidity-trade/ccxt-exchanges";
import { LiquidityEdgexTrade } from "../services/liquidity-trade/edgex";
import { LiquidityHyperliquidTrade } from "../services/liquidity-trade/hyperliquid";
import { LiquidityTradeBase } from "../services/liquidity-trade/liquidity-trade-base";
import { LiquidityMexcTrade } from "../services/liquidity-trade/mexc";
import { LiquidityOkxTrade } from "../services/liquidity-trade/okx";
import { getIV, getKey, merkleRoot } from "../utils/hash";

const KEY_LENGTH = 16;

type TradeConstructor = new (options: any, sessionId: string) => LiquidityTradeBase;

const TRADE_CLASSES: { [exchange: string]: TradeConstructor } = {
  [ExchangeType.BINANCE]: LiquidityBinanceTrade,
  [ExchangeType.MEXC]: LiquidityMexcTrade,
  [ExchangeType.OKX]: LiquidityOkxTrade,
  [ExchangeType.HYPERLIQUID]: LiquidityHyperliquidTrade,
  [ExchangeType.BYBIT]: LiquidityBybitTrade,
  [ExchangeType.COINBASE]: LiquidityCoinbaseTrade,
  [ExchangeType.KRAKEN]: LiquidityKrakenTrade,
  [ExchangeType.GATE]: LiquidityGateTrade,
  [ExchangeType.BITGET]: LiquidityBitgetTrade,
  [ExchangeType.BINGX]: LiquidityBingxTrade,
  [ExchangeType.LBANK]: LiquidityLbankTrade,
  [ExchangeType.CRYPTOCOM]: LiquidityCryptocomTrade,
  [ExchangeType.KUCOIN]: LiquidityKucoinTrade,
  [ExchangeType.LIGHTER]: LiquidityLighterTrade,
  [ExchangeType.ASTER]: LiquidityAsterTrade,
  [ExchangeType.EDGEX]: LiquidityEdgexTrade,
  [ExchangeType.PARADEX]: LiquidityParadexTrade,
};

const _sessions: Map<string, LiquidityTradeBase> = new Map<string, LiquidityTradeBase>();
// sessions whose service is still starting, so concurrent logins with the same keys share one instance
const _pendingSessions: Map<string, Promise<string>> = new Map<string, Promise<string>>();

export const createSession = async (exchange: ExchangeType, options: any): Promise<string> => {
  const TradeClass = TRADE_CLASSES[exchange];
  if (!TradeClass)
    return "";

  const key = generateSessionKey(exchange, options);
  if (_sessions.has(key))
    return key;

  if (!_pendingSessions.has(key)) {
    const pending = (async () => {
      const trade = new TradeClass(options, key);
      await trade.mtsStartService();
      _sessions.set(key, trade);

      logger.info(`session created. exchange: ${exchange}`);

      return key;
    })().finally(() => _pendingSessions.delete(key));

    _pendingSessions.set(key, pending);
  }

  return await _pendingSessions.get(key);
}

export const removeSession = async (sessionKey: string): Promise<boolean> => {
  const trade = getSessionByKey(sessionKey);
  if (trade == null)
    return false;

  _sessions.delete(sessionKey);
  await trade.mtsStopService();

  logger.info(`session removed. sessionKey: ${sessionKey}`);

  return true;
}

const getSessionCredentials = (exchange: ExchangeType, options: any): string[] => {
  switch (exchange) {
    case ExchangeType.BINANCE:
      return [options.apiKey, options.apiSecret];
    case ExchangeType.MEXC:
      return [options.accessKey || options.apiKey, options.secretKey || options.apiSecret];
    case ExchangeType.OKX:
      return [options.apiKey, options.apiSecret, options.apiPass];
    case ExchangeType.HYPERLIQUID:
      return [options.apiKey];
    default:
      // every credential an adapter may use, so sessions with different accounts or keys never share an instance
      return [options.apiKey, options.apiSecret, options.apiPass, options.accountId, options.privateKey,
              options.futuresApiKey, options.futuresApiSecret, options.accountIndex, options.apiKeyIndex].map(value => `${value ?? ""}`);
  }
}

const generateSessionKey = (exchange: ExchangeType, options: any): string => {
  return merkleRoot([getIV(), getKey(), ...getSessionCredentials(exchange, options)]).slice(0, KEY_LENGTH);
}

export const getSessionByKey = (sessionKey: string): LiquidityTradeBase => {
  return _sessions.get(sessionKey) ?? null;
}
