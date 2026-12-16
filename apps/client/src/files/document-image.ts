import { createContext, type ComponentProps, type ReactNode } from 'react';

export type ImageProps = Pick<ComponentProps<'img'>, 'src' | 'alt' | 'title' | 'width' | 'height' | 'style'>;

/* An image of a document as its `src` reads and as a path of this machine, which is null for one that names no file. */
export type DocumentImageProps = ImageProps & { path: string | null };

/*
 * Who draws the images of a document instead of the files panel, such as an export, which reads each one within the
 * project and says when it is still loading or failed. A function that returns the element, so the document never
 * takes a component from context in render.
 */
export const DocumentImageContext = createContext<((props: DocumentImageProps) => ReactNode) | null>(null);
