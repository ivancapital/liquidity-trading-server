
export const mtsGetLogSpreadWithoutAverageSeire = (source1: number[], source2: number[]) => {
  const result: number[] = [];

  for (var i = 0; i < source1.length; i++) {
    result[i] = (Math.log(source1[i]) - Math.log(source2[i])) * 100;
  }

  return result;
}