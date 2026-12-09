import type { z } from "zod";
import { photoRightsSchema } from "../../domain/content/types.js";

export type EditorialPhotoRights = z.infer<typeof photoRightsSchema>;
export type EditorialPressImage = {
  buffer: Buffer;
  sourcePageUrl: string;
  imageUrl: string;
  altText: string;
  credit: string;
  photoRights: EditorialPhotoRights;
};
