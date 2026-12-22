
import { Bar } from "../models/public";
import { convertToLogRate, getAverage, getCorVariance, getSum, getVariance } from "../utils/mathHelper";

export const mtsGetMovingAverageValue = (source: number[], period: number, index: number = 0): number => {
  const subArray = source.slice(source.length - period - index, source.length - index);

  var sum = 0;
  subArray.forEach(value => {
    sum += value;
  });

  return sum / subArray.length;
}

export const mtsGetBollingerBandsValues = (source: number[], period: number, multiplier: number, index: number = 0): [number, number, number] => {
  const subArray = source.slice(source.length - period - index, source.length - index);
  const ma = mtsGetMovingAverageValue(subArray, subArray.length);
  var stdDev = 0;

  subArray.forEach(value => {
    stdDev += Math.pow(value - ma, 2);
  });

  const offset = Math.sqrt(stdDev / subArray.length) * multiplier;

  return [ma + offset, ma, ma - offset];
}

export const mtsGetBollingerBandsValue = (source: number[], multiplier: number, serieIndex: number): number => {
  var [upper, middle, lower] = mtsGetBollingerBandsValues(source, source.length, multiplier);

  switch (serieIndex) {
    case 0: return upper;
    case 1: return middle;
    case 2: return lower;
  }

  throw `[mtsGetBollingerBandsValue] invalid serie index. index = ${serieIndex}`;
}

export const mtsGetBBHeight = (source: number[], multiplier: number): number => {
  const ma = mtsGetMovingAverageValue(source, source.length);
  
  var stdDev = 0;

  source.forEach(value => {
    stdDev += Math.pow(value - ma, 2);
  });

  const offset = Math.sqrt(stdDev / source.length) * multiplier;

  return offset * 2;
}

export const mtsGetBBHeightAverage = (source: number[], period: number, multiplier: number): number => {
  var sum = 0;
  for (var i = 0; i <= source.length - period; i++) {
    const subArray = source.slice(i, i + period);
    sum += mtsGetBBHeight(subArray, multiplier);  
  }

  return sum / (source.length - period + 1);
}

export const mtsGetBBLastCrossInfo = (bars: Bar[], period: number, multiplier: number, startIndex: number = 0): [number, number] => {
  for (var i = bars.length - 1 - startIndex; i >= period; i--) {
    const close = bars.filter((bar, index) => index >= i + 1 - period && index <= i).map(bar => bar.close);

    const ma = mtsGetMovingAverageValue(close, close.length);

    if (bars[i].high >= ma && bars[i].low <= ma) {
      var stdDev = 0;

      close.forEach(value => {
        stdDev += Math.pow(value - ma, 2);
      });
    
      const offset = Math.sqrt(stdDev / close.length) * multiplier;

      return [bars.length - i - 1, offset * 2];
    }
  }
  
  return [-1, 0];
}

export const mtsGetBBLastCrossHeight = (bars: Bar[], period: number, multiplier: number, startIndex: number = 0): number => {
  const [index, height] = mtsGetBBLastCrossInfo(bars, period, multiplier, startIndex);
  
  return height;
}

export const mtsGetBBLastUpCrossIndex = (bars: Bar[], period: number, multiplier: number, startIndex: number = 0): number => {  
  for (var i = bars.length - 1 - startIndex; i >= period; i--) {
    const closes = bars.filter((bar, index) => index >= i + 1 - period && index <= i).map(bar => bar.close);

    const [upper, middle, lower] = mtsGetBollingerBandsValues(closes, closes.length, multiplier);

    if (bars[i].high > upper) {
      return bars.length - i - 1;
    }
  }
  
  return 0;
}

export const mtsGetBBLastMainCrossIndex = (bars: Bar[], period: number, startIndex: number = 0): number => {  
  for (var i = bars.length - 1 - startIndex; i >= period; i--) {
    const closes = bars.filter((bar, index) => index >= i + 1 - period && index <= i).map(bar => bar.close);

    const ma = mtsGetMovingAverageValue(closes, closes.length);

    if (bars[i].high >= ma && bars[i].low <= ma) {
      return bars.length - i - 1;
    }
  }
  
  return 0;
}

export const mtsGetBBLastDownCrossIndex = (bars: Bar[], period: number, multiplier: number, startIndex: number = 0): number => {  
  for (var i = bars.length - 1 - startIndex; i >= period; i--) {
    const closes = bars.filter((bar, index) => index >= i + 1 - period && index <= i).map(bar => bar.close);

    const [upper, middle, lower] = mtsGetBollingerBandsValues(closes, closes.length, multiplier);

    if (bars[i].low < lower) {
      return bars.length - i - 1;
    }
  }
  
  return 0;
}

export const mtsGetBBLastCrossHeightChange = (bars: Bar[], period: number, multiplier: number, startIndex: number): number => {
  const lastCrossHeight = mtsGetBBLastCrossHeight(bars, period, multiplier, startIndex);
  const close = bars.filter((bar, index) => index >= bars.length - period).map(bar => bar.close);
  const height = mtsGetBBHeight(close, multiplier);
  
  return Math.round(height / lastCrossHeight * 100 * 100) / 100;
}

export const mtsGetBBDeviation = (source: number[], multiplier: number) => {
  const last = source[source.length - 1];

  const [upper, middle, lower] = mtsGetBollingerBandsValues(source, source.length, multiplier);

  return (last - lower) / (upper - lower) * 100;
}

export const mtsGetCorelation = (data1: number[], data2: number[]): number => {
  const average1 = getAverage(data1);
  const average2 = getAverage(data2);

  const value1 = getSum(data1.map((val, index) => (val - average1) * (data2[index] - average2)));
  const value2 = getSum(data1.map(val => (val - average1) * (val - average1)));
  const value3 = getSum(data2.map(val => (val - average2) * (val - average2)));

  return value1 / Math.sqrt(value2 * value3);
}

export const mtsGetBetaCointegrationCoefficient = (data1: number[], data2: number[]): number => {
  const lgData1 = convertToLogRate(data1);
  const lgData2 = convertToLogRate(data2);

  return getCorVariance(lgData1, lgData2) / getVariance(lgData2);
}
