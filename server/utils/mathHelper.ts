
export const getSum = (data: number[]): number => {
  return data.reduce((a, c) => a + c, 0);
}

export const getAverage = (data: number[]): number => {
  return getSum(data) / data.length;
}

export const convertToLogRate = (data: number[]): number[] => {
  return data.map(val => Math.log(val));
}

export const getCorVariance = (data1: number[], data2: number[]) => {
  const average1 = getAverage(data1);
  const average2 = getAverage(data2);
  const sum = getSum(data1.map((val, index) => (val - average1) * (data2[index] - average2)));

  return sum / data1.length;
}

export const getVariance = (data: number[]) => {
  const average = getAverage(data);
  const sum = getSum(data.map(val => (val - average) * (val - average)));

  return sum / data.length;
}
