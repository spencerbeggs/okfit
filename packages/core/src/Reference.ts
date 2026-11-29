import { Option } from "effect";

/** A parsed named reference: the declared reference name and the path inside its root. @public */
export interface NamedReference {
	readonly name: string;
	readonly path: string;
}

const NAME = /^[a-z][a-z0-9-]{1,31}$/;

/**
 * Named-reference parsing: `name:path` where `name` is a declared reference root.
 * URL schemes are reserved so a link such as `https://x.dev` is never read as a reference. @public
 */
export class Reference {
	private constructor() {}

	/** URL schemes a reference name may not take. */
	static readonly RESERVED_SCHEMES: ReadonlySet<string> = new Set([
		"http",
		"https",
		"ftp",
		"file",
		"mailto",
		"git",
		"ssh",
		"data",
		"urn",
		"tel",
		"ws",
		"wss",
	]);

	/** Lower-case letter first, then letters, digits or hyphens, two to 32 characters, not reserved; two characters minimum so a drive letter is never a name. */
	static readonly isValidName = (name: string): boolean => NAME.test(name) && !Reference.RESERVED_SCHEMES.has(name);

	/** `Some` only when the text before the first `:` is a declared name and the rest does not start with `//`. */
	static readonly parse = (value: string, names: ReadonlySet<string>): Option.Option<NamedReference> => {
		const colon = value.indexOf(":");
		if (colon < 0) {
			return Option.none();
		}
		const name = value.slice(0, colon);
		const path = value.slice(colon + 1);
		return names.has(name) && !path.startsWith("//") ? Option.some({ name, path }) : Option.none();
	};
}
