import { v4, v7 } from "uuid";

/** Свои id: UUID v7 растут со временем, поэтому «от новых к старым» сортируется по индексу id. */
export const newId = (): string => v7();

/** taskUUID для Runware: провайдер требует UUID v4. */
export const newProviderTaskId = (): string => v4();
