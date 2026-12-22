import axios from "axios";

import { logger } from "../monitor/logger";

export const mtsSendTelegramMessage = async (chatId: string, message: string): Promise<boolean> => {
  try {
    const url = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage?chat_id=${chatId}&text=${message}`;
    await axios.get(url);    
    
    return true;
  } catch (error: any) {
    logger.error('mtsSendTelegramMessage error', error?.response?.data ?? error?.message ?? error);
    return false;
  }
}
