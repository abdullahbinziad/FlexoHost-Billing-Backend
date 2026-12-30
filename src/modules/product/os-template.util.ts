/** OS for a VPS order: the customer's choice if the product offers it, else the product's default. */
export function chooseOsTemplate(offered: unknown, requested: unknown): string | undefined {
    const options = Array.isArray(offered) ? offered.map(String) : [];
    if (!requested) return options[0];
    const choice = String(requested);
    if (!options.includes(choice)) throw new Error('The selected operating system is not available for this product');
    return choice;
}
